//! Confidence Model — Bayesian confidence tracking using Beta distributions.
//!
//! Every assertion wrkr makes (finding severity, test quality, invariant validity,
//! bug classification) carries implicit confidence. The existing system uses
//! fixed thresholds. This module replaces them with proper Bayesian priors
//! that update with evidence.
//!
//! The Beta distribution is the conjugate prior for Bernoulli trials, making it
//! perfect for binary outcomes (correct/incorrect, TP/FP, pass/fail):
//!
//!   Beta(α, β) where:
//!     α = successes + prior_α
//!     β = failures + prior_β
//!     mean = α / (α + β)
//!     variance = αβ / ((α+β)²(α+β+1))
//!
//! Key insight: confidence is NOT just "how often we're right" — it's how
//! certain we are about how often we're right. Beta captures both.

use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::path::Path;

const CONFIDENCE_FILE: &str = ".wrkr/confidence-model.json";

// ─── Beta distribution ──────────────────────────────────────────────────────

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct BetaDist {
    /// Successes (α parameter)
    pub alpha: f64,
    /// Failures (β parameter)
    pub beta: f64,
}

impl BetaDist {
    /// Uninformative prior (Beta(1,1) = uniform)
    pub fn uniform() -> Self {
        Self { alpha: 1.0, beta: 1.0 }
    }

    /// Weak prior toward success (e.g., "probably correct")
    pub fn weak_success() -> Self {
        Self { alpha: 2.0, beta: 1.0 }
    }

    /// Moderate prior (e.g., "about 80% reliable")
    pub fn moderate(expected_rate: f64) -> Self {
        let n = 5.0;
        Self {
            alpha: expected_rate * n + 1.0,
            beta: (1.0 - expected_rate) * n + 1.0,
        }
    }

    /// Observe a success.
    pub fn success(&mut self) {
        self.alpha += 1.0;
    }

    /// Observe a failure.
    pub fn failure(&mut self) {
        self.beta += 1.0;
    }

    /// Observe a batch: n_success successes out of n_total.
    pub fn observe_batch(&mut self, n_success: u64, n_total: u64) {
        self.alpha += n_success as f64;
        self.beta += (n_total - n_success) as f64;
    }

    /// Posterior mean = E[p] = α / (α + β)
    pub fn mean(&self) -> f64 {
        self.alpha / (self.alpha + self.beta)
    }

    /// Posterior variance = Var[p]
    pub fn variance(&self) -> f64 {
        let ab = self.alpha + self.beta;
        (self.alpha * self.beta) / (ab * ab * (ab + 1.0))
    }

    /// Standard deviation
    pub fn stddev(&self) -> f64 {
        self.variance().sqrt()
    }

    /// Total observations
    pub fn observations(&self) -> f64 {
        self.alpha + self.beta - 2.0 // subtract the prior
    }

    /// Is this distribution "warm" (enough observations to be meaningful)?
    pub fn is_warm(&self) -> bool {
        self.observations() >= 5.0
    }

    /// 95% credible interval lower bound (approximate).
    /// Uses the normal approximation for Beta when n is moderate.
    pub fn lower_bound_95(&self) -> f64 {
        (self.mean() - 1.96 * self.stddev()).max(0.0)
    }

    /// 95% credible interval upper bound (approximate).
    pub fn upper_bound_95(&self) -> f64 {
        (self.mean() + 1.96 * self.stddev()).min(1.0)
    }

    /// Confidence level: how tight is the credible interval?
    /// Returns a value in [0, 1] where 1 = very certain.
    pub fn certainty(&self) -> f64 {
        let interval_width = self.upper_bound_95() - self.lower_bound_95();
        (1.0 - interval_width).max(0.0)
    }

    /// Apply time decay: shrink observations toward the prior.
    /// decay_factor in [0, 1] where 0 = no decay, 1 = full reset.
    pub fn decay(&mut self, decay_factor: f64) {
        let df = decay_factor.clamp(0.0, 1.0);
        self.alpha = 1.0 + (self.alpha - 1.0) * (1.0 - df);
        self.beta = 1.0 + (self.beta - 1.0) * (1.0 - df);
    }
}

impl Default for BetaDist {
    fn default() -> Self {
        Self::uniform()
    }
}

// ─── Confidence model ───────────────────────────────────────────────────────

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
pub struct ConfidenceModel {
    /// Per-rule finding accuracy: rule_id → Beta(TP, FP)
    pub rule_accuracy: HashMap<String, BetaDist>,
    /// Per-rule severity accuracy: rule_id → Beta(correct, overridden)
    pub severity_accuracy: HashMap<String, BetaDist>,
    /// Test generation reliability: method → Beta(pass, fail)
    pub test_gen_reliability: HashMap<String, BetaDist>,
    /// Bug classifier accuracy: class → Beta(correct, incorrect)
    pub classifier_accuracy: HashMap<String, BetaDist>,
    /// Invariant validity: invariant_kind → Beta(held, violated_incorrectly)
    pub invariant_validity: HashMap<String, BetaDist>,
    /// Overall system reliability for HITL auto-approve decisions
    pub auto_approve_reliability: BetaDist,
    pub version: u32,
}

impl ConfidenceModel {
    /// Record that a rule's finding was a true positive (user fixed or acknowledged).
    pub fn rule_true_positive(&mut self, rule_id: &str) {
        self.rule_accuracy.entry(rule_id.to_string())
            .or_insert_with(BetaDist::uniform)
            .success();
        self.version += 1;
    }

    /// Record that a rule's finding was a false positive (user dismissed).
    pub fn rule_false_positive(&mut self, rule_id: &str) {
        self.rule_accuracy.entry(rule_id.to_string())
            .or_insert_with(BetaDist::uniform)
            .failure();
        self.version += 1;
    }

    /// Get the estimated true positive rate for a rule.
    pub fn rule_tp_rate(&self, rule_id: &str) -> Option<f64> {
        self.rule_accuracy.get(rule_id).filter(|b| b.is_warm()).map(|b| b.mean())
    }

    /// Get the confidence that this rule is reliable (tight interval, high mean).
    pub fn rule_confidence(&self, rule_id: &str) -> f64 {
        self.rule_accuracy.get(rule_id)
            .map(|b| b.mean() * b.certainty())
            .unwrap_or(0.5)
    }

    /// Record test generation outcome.
    pub fn test_gen_outcome(&mut self, method: &str, passed: bool) {
        let entry = self.test_gen_reliability.entry(method.to_string())
            .or_insert_with(|| BetaDist::moderate(0.7));
        if passed { entry.success(); } else { entry.failure(); }
        self.version += 1;
    }

    /// Get the reliability of a test generation method.
    pub fn test_gen_reliability(&self, method: &str) -> f64 {
        self.test_gen_reliability.get(method)
            .map(|b| b.mean())
            .unwrap_or(0.5)
    }

    /// Should we auto-approve a test given current reliability?
    pub fn should_auto_approve(&self, method: &str, quality_score: f64) -> bool {
        let method_reliability = self.test_gen_reliability(method);
        let system_reliability = self.auto_approve_reliability.mean();
        // Auto-approve only if: method is reliable AND quality is high AND system track record is good
        method_reliability > 0.8 && quality_score > 0.85 && system_reliability > 0.7
    }

    /// Record a bug classification outcome.
    pub fn classifier_outcome(&mut self, predicted_class: &str, was_correct: bool) {
        let entry = self.classifier_accuracy.entry(predicted_class.to_string())
            .or_insert_with(BetaDist::uniform);
        if was_correct { entry.success(); } else { entry.failure(); }
        self.version += 1;
    }

    /// Get classifier accuracy for a verdict type.
    pub fn classifier_accuracy_for(&self, class: &str) -> f64 {
        self.classifier_accuracy.get(class)
            .map(|b| b.mean())
            .unwrap_or(0.5)
    }

    /// Record invariant outcome.
    pub fn invariant_outcome(&mut self, kind: &str, held: bool) {
        let entry = self.invariant_validity.entry(kind.to_string())
            .or_insert_with(|| BetaDist::weak_success());
        if held { entry.success(); } else { entry.failure(); }
        self.version += 1;
    }

    /// Apply periodic decay to prevent old observations from dominating.
    pub fn periodic_decay(&mut self, decay_factor: f64) {
        for beta in self.rule_accuracy.values_mut() { beta.decay(decay_factor); }
        for beta in self.severity_accuracy.values_mut() { beta.decay(decay_factor); }
        for beta in self.test_gen_reliability.values_mut() { beta.decay(decay_factor); }
        for beta in self.classifier_accuracy.values_mut() { beta.decay(decay_factor); }
        for beta in self.invariant_validity.values_mut() { beta.decay(decay_factor); }
        self.auto_approve_reliability.decay(decay_factor);
        self.version += 1;
    }

    /// Summary for context injection.
    pub fn to_context_lines(&self) -> Vec<String> {
        let mut lines = Vec::new();

        // Rules with low confidence (unreliable findings)
        let unreliable_rules: Vec<_> = self.rule_accuracy.iter()
            .filter(|(_, b)| b.is_warm() && b.mean() < 0.5)
            .map(|(k, b)| format!("{} ({:.0}% TP)", k, b.mean() * 100.0))
            .collect();
        if !unreliable_rules.is_empty() {
            lines.push(format!("Unreliable rules (low TP rate): {}", unreliable_rules.join(", ")));
        }

        // Test generation reliability
        let mut methods: Vec<_> = self.test_gen_reliability.iter()
            .filter(|(_, b)| b.is_warm())
            .map(|(k, b)| (k.clone(), b.mean()))
            .collect();
        methods.sort_by(|a, b| b.1.partial_cmp(&a.1).unwrap_or(std::cmp::Ordering::Equal));
        if !methods.is_empty() {
            let strs: Vec<_> = methods.iter()
                .map(|(m, r)| format!("{}: {:.0}%", m, r * 100.0))
                .collect();
            lines.push(format!("Test gen reliability: {}", strs.join(", ")));
        }

        // Auto-approve status
        if self.auto_approve_reliability.is_warm() {
            let r = self.auto_approve_reliability.mean();
            let label = if r > 0.8 { "high" } else if r > 0.5 { "moderate" } else { "low" };
            lines.push(format!("Auto-approve reliability: {:.0}% ({})", r * 100.0, label));
        }

        lines
    }
}

// ─── Persistence ────────────────────────────────────────────────────────────

pub fn load_confidence(project_root: &Path) -> ConfidenceModel {
    let path = project_root.join(CONFIDENCE_FILE);
    match std::fs::read_to_string(&path) {
        Ok(content) => serde_json::from_str(&content).unwrap_or_default(),
        Err(_) => ConfidenceModel::default(),
    }
}

pub fn save_confidence(project_root: &Path, model: &ConfidenceModel) -> std::io::Result<()> {
    let path = project_root.join(CONFIDENCE_FILE);
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent)?;
    }
    let json = serde_json::to_string_pretty(model)
        .map_err(|e| std::io::Error::new(std::io::ErrorKind::Other, e))?;
    std::fs::write(&path, json)
}

// ─── Tests ──────────────────────────────────────────────────────────────────

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn beta_uniform_starts_at_half() {
        let b = BetaDist::uniform();
        assert!((b.mean() - 0.5).abs() < 0.001);
    }

    #[test]
    fn beta_converges_with_evidence() {
        let mut b = BetaDist::uniform();
        for _ in 0..20 { b.success(); }
        assert!(b.mean() > 0.9, "After 20 successes, mean should be high: {}", b.mean());
        assert!(b.certainty() > 0.5, "Should have moderate certainty: {}", b.certainty());
    }

    #[test]
    fn beta_batch_matches_sequential() {
        let mut seq = BetaDist::uniform();
        for _ in 0..10 { seq.success(); }
        for _ in 0..3 { seq.failure(); }

        let mut batch = BetaDist::uniform();
        batch.observe_batch(10, 13);

        assert!((seq.mean() - batch.mean()).abs() < 0.001);
    }

    #[test]
    fn beta_credible_interval_narrows() {
        let mut b = BetaDist::uniform();
        let initial_width = b.upper_bound_95() - b.lower_bound_95();
        for _ in 0..50 { b.success(); }
        for _ in 0..10 { b.failure(); }
        let final_width = b.upper_bound_95() - b.lower_bound_95();
        assert!(final_width < initial_width, "Interval should narrow: {} → {}", initial_width, final_width);
    }

    #[test]
    fn beta_decay_shrinks_toward_prior() {
        let mut b = BetaDist::uniform();
        for _ in 0..20 { b.success(); }
        let before = b.mean();
        b.decay(0.5);
        let after = b.mean();
        assert!((after - 0.5).abs() < (before - 0.5).abs(),
            "Decay should move toward 0.5: {} → {}", before, after);
    }

    #[test]
    fn rule_confidence_tracks() {
        let mut model = ConfidenceModel::default();
        for _ in 0..15 { model.rule_true_positive("DIM200"); }
        for _ in 0..2 { model.rule_false_positive("DIM200"); }

        let tp_rate = model.rule_tp_rate("DIM200").unwrap();
        assert!(tp_rate > 0.8, "TP rate should be high: {}", tp_rate);

        let confidence = model.rule_confidence("DIM200");
        assert!(confidence > 0.5, "Confidence should be moderate+: {}", confidence);
    }

    #[test]
    fn auto_approve_conservative() {
        let model = ConfidenceModel::default();
        // Fresh model shouldn't auto-approve anything
        assert!(!model.should_auto_approve("llm", 0.9));
    }

    #[test]
    fn auto_approve_after_track_record() {
        let mut model = ConfidenceModel::default();
        for _ in 0..20 {
            model.test_gen_outcome("deterministic", true);
            model.auto_approve_reliability.success();
        }

        assert!(model.should_auto_approve("deterministic", 0.9));
        assert!(!model.should_auto_approve("deterministic", 0.5));
    }

    #[test]
    fn periodic_decay_prevents_stale() {
        let mut model = ConfidenceModel::default();
        for _ in 0..100 { model.rule_true_positive("OLD_RULE"); }
        let before = model.rule_accuracy.get("OLD_RULE").unwrap().observations();
        model.periodic_decay(0.3);
        let after = model.rule_accuracy.get("OLD_RULE").unwrap().observations();
        assert!(after < before, "Decay should reduce observations: {} → {}", before, after);
    }

    #[test]
    fn persistence_roundtrip() {
        let dir = std::env::temp_dir().join("wrkr-confidence-test");
        let _ = std::fs::create_dir_all(&dir);

        let mut model = ConfidenceModel::default();
        model.rule_true_positive("R1");
        model.rule_false_positive("R1");

        save_confidence(&dir, &model).unwrap();
        let loaded = load_confidence(&dir);
        assert!(loaded.rule_accuracy.contains_key("R1"));
        let r1 = loaded.rule_accuracy.get("R1").unwrap();
        assert_eq!(r1.alpha, 2.0); // 1 prior + 1 success
        assert_eq!(r1.beta, 2.0);  // 1 prior + 1 failure

        let _ = std::fs::remove_dir_all(&dir);
    }
}
