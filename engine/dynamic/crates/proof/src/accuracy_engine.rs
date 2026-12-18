//! Novel accuracy engine for wrkr.
//!
//! Combines four novel techniques to achieve higher accuracy than
//! any single approach:
//!
//! 1. **Bayesian Proof Scoring** — confidence updates with each observation
//! 2. **Differential Testing** — detect behavioral divergence between versions
//! 3. **Mutation-guided Gap Detection** — surviving mutants reveal weak coverage
//! 4. **Speculative Validation** — predict and pre-run likely-failing tests
//!
//! Each technique feeds back into the others:
//! - Bayesian scores prioritize which symbols to mutate
//! - Surviving mutants lower Bayesian confidence
//! - Differential tests generate new observations
//! - Speculative validation focuses on low-confidence symbols

use serde::{Deserialize, Serialize};
use std::collections::HashMap;

// ─── 1. Bayesian Proof Scoring ──────────────────────────────────────────
//
// Instead of fixed confidence values (0.99, 0.95, 0.85), we maintain a
// Beta distribution for each symbol's "correctness probability".
// Each test pass/fail observation updates the distribution.
// This lets us express uncertainty in a principled way.

/// Bayesian confidence tracker for a single symbol.
/// Uses a Beta distribution: Beta(alpha, beta).
/// - alpha = "success" observations + prior
/// - beta = "failure" observations + prior
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct BayesianScore {
    pub symbol_hash: u64,
    /// Successes (test passes, positive observations)
    pub alpha: f64,
    /// Failures (test fails, negative observations)
    pub beta: f64,
    /// Timestamp of last update
    pub last_updated_ms: u64,
    /// Number of observations
    pub observations: u32,
}

impl BayesianScore {
    /// Create with an uninformative prior (Beta(1,1) = uniform).
    pub fn uninformative(symbol_hash: u64) -> Self {
        Self {
            symbol_hash,
            alpha: 1.0,
            beta: 1.0,
            last_updated_ms: 0,
            observations: 0,
        }
    }

    /// Create with a mild prior favoring correctness (most code works).
    pub fn default_prior(symbol_hash: u64) -> Self {
        Self {
            symbol_hash,
            alpha: 2.0,
            beta: 1.0,
            last_updated_ms: 0,
            observations: 0,
        }
    }

    /// Update with a test observation.
    pub fn observe(&mut self, passed: bool) {
        if passed {
            self.alpha += 1.0;
        } else {
            self.beta += 1.0;
        }
        self.observations += 1;
        self.last_updated_ms = now_ms();
    }

    /// Update with a mutation result. Surviving mutant = negative signal.
    pub fn observe_mutation(&mut self, killed: bool) {
        if killed {
            self.alpha += 0.5;
        } else {
            // Surviving mutant is a strong signal that tests are weak
            self.beta += 2.0;
        }
        self.observations += 1;
        self.last_updated_ms = now_ms();
    }

    /// Mean of the Beta distribution: E[X] = alpha / (alpha + beta).
    pub fn mean_confidence(&self) -> f64 {
        self.alpha / (self.alpha + self.beta)
    }

    /// Variance of the distribution: higher = more uncertain.
    pub fn variance(&self) -> f64 {
        let sum = self.alpha + self.beta;
        (self.alpha * self.beta) / (sum * sum * (sum + 1.0))
    }

    /// Lower bound of 95% credible interval.
    /// This is the "conservative" estimate — useful for quality gates.
    pub fn lower_bound_95(&self) -> f64 {
        // Approximation via normal approximation to Beta
        let mean = self.mean_confidence();
        let std = self.variance().sqrt();
        (mean - 1.96 * std).max(0.0)
    }

    /// Entropy of the distribution (bits). High entropy = high uncertainty.
    pub fn entropy(&self) -> f64 {
        let mean = self.mean_confidence();
        if mean <= 0.0 || mean >= 1.0 {
            return 0.0;
        }
        -(mean * mean.ln() + (1.0 - mean) * (1.0 - mean).ln())
    }

    /// Apply time decay — old observations matter less.
    /// Call periodically (e.g., monthly).
    pub fn time_decay(&mut self, decay_factor: f64) {
        self.alpha = 1.0 + (self.alpha - 1.0) * decay_factor;
        self.beta = 1.0 + (self.beta - 1.0) * decay_factor;
    }
}

/// The full scoring table for a project.
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct BayesianScoreTable {
    pub scores: HashMap<u64, BayesianScore>,
    pub version: u32,
}

impl BayesianScoreTable {
    pub fn get_or_create(&mut self, symbol_hash: u64) -> &mut BayesianScore {
        self.scores
            .entry(symbol_hash)
            .or_insert_with(|| BayesianScore::default_prior(symbol_hash))
    }

    pub fn observe_test(&mut self, symbol_hash: u64, passed: bool) {
        self.get_or_create(symbol_hash).observe(passed);
    }

    pub fn observe_mutation(&mut self, symbol_hash: u64, killed: bool) {
        self.get_or_create(symbol_hash).observe_mutation(killed);
    }

    /// Symbols sorted by uncertainty (highest variance first).
    /// These are the best candidates for more testing.
    pub fn most_uncertain(&self, limit: usize) -> Vec<(u64, f64)> {
        let mut entries: Vec<_> = self.scores
            .iter()
            .map(|(h, s)| (*h, s.variance()))
            .collect();
        entries.sort_by(|a, b| b.1.partial_cmp(&a.1).unwrap_or(std::cmp::Ordering::Equal));
        entries.truncate(limit);
        entries
    }

    /// Symbols sorted by lowest confidence (most likely to be buggy).
    pub fn lowest_confidence(&self, limit: usize) -> Vec<(u64, f64)> {
        let mut entries: Vec<_> = self.scores
            .iter()
            .map(|(h, s)| (*h, s.mean_confidence()))
            .collect();
        entries.sort_by(|a, b| a.1.partial_cmp(&b.1).unwrap_or(std::cmp::Ordering::Equal));
        entries.truncate(limit);
        entries
    }

    /// Overall project confidence: weighted average.
    pub fn project_confidence(&self) -> f64 {
        if self.scores.is_empty() {
            return 0.0;
        }
        let (sum_weighted, sum_obs): (f64, f64) = self.scores
            .values()
            .map(|s| {
                let weight = s.observations as f64 + 1.0;
                (s.mean_confidence() * weight, weight)
            })
            .fold((0.0, 0.0), |(aw, bw), (a, b)| (aw + a, bw + b));
        sum_weighted / sum_obs
    }

    /// Apply time decay to all scores.
    pub fn decay_all(&mut self, factor: f64) {
        for score in self.scores.values_mut() {
            score.time_decay(factor);
        }
    }
}

// ─── 2. Differential Testing ────────────────────────────────────────────
//
// Detect behavioral divergence by comparing outputs of the same
// function between base (main) and live (PR) versions.

/// A differential test case: same inputs, compare outputs.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct DiffTestCase {
    pub symbol_hash: u64,
    pub fqn: String,
    pub inputs: Vec<serde_json::Value>,
    pub base_output: Option<serde_json::Value>,
    pub live_output: Option<serde_json::Value>,
    pub diverged: bool,
    pub divergence_kind: Option<DivergenceKind>,
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
pub enum DivergenceKind {
    /// Output value differs
    ValueDivergence,
    /// Return type changed
    TypeDivergence,
    /// New exception/error
    ErrorDivergence,
    /// Performance regression (>2x slower)
    PerformanceDivergence,
    /// Side effect changed (file write, network call, etc.)
    SideEffectDivergence,
}

/// Plan for differential testing of changed symbols.
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct DiffTestPlan {
    pub cases: Vec<DiffTestCase>,
    pub total_changed: usize,
    pub testable_changed: usize,
}

impl DiffTestPlan {
    /// Generate a diff test plan from a graph delta.
    pub fn from_delta(delta: &wrkr_core::GraphDelta, graph: &wrkr_core::graph::Graph) -> Self {
        let mut cases = Vec::new();

        for changed in &delta.changed {
            if let Some(sym) = graph.get(changed.hash) {
                let source = sym.source();
                // Only test function-like symbols that have inputs/outputs
                if source.contains("fn ") || source.contains("function ") || source.contains("def ") {
                    cases.push(DiffTestCase {
                        symbol_hash: changed.hash,
                        fqn: changed.fqn.clone(),
                        inputs: Vec::new(),
                        base_output: None,
                        live_output: None,
                        diverged: false,
                        divergence_kind: None,
                    });
                }
            }
        }

        let total = delta.changed.len();
        let testable = cases.len();

        Self {
            cases,
            total_changed: total,
            testable_changed: testable,
        }
    }

    /// Mark a case as diverged.
    pub fn mark_diverged(&mut self, symbol_hash: u64, kind: DivergenceKind) {
        if let Some(case) = self.cases.iter_mut().find(|c| c.symbol_hash == symbol_hash) {
            case.diverged = true;
            case.divergence_kind = Some(kind);
        }
    }

    /// Get all diverged cases.
    pub fn diverged(&self) -> Vec<&DiffTestCase> {
        self.cases.iter().filter(|c| c.diverged).collect()
    }
}

// ─── 3. Mutation-guided Gap Detection ───────────────────────────────────
//
// Instead of randomly mutating the whole codebase, use Bayesian scores
// to focus mutations on the most uncertain symbols.

/// A mutation that survived testing (i.e., no test caught it).
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SurvivorMutant {
    pub symbol_hash: u64,
    pub fqn: String,
    pub mutation_kind: String,
    pub original_line: String,
    pub mutated_line: String,
    pub line_number: u32,
}

/// Strategy for mutation-guided testing.
#[derive(Debug, Clone, Default)]
pub struct MutationStrategy {
    /// Symbols to mutate, ordered by priority (lowest confidence first).
    pub targets: Vec<MutationTarget>,
    /// Budget: maximum number of mutations to run.
    pub budget: usize,
}

#[derive(Debug, Clone)]
pub struct MutationTarget {
    pub symbol_hash: u64,
    pub fqn: String,
    pub bayesian_confidence: f64,
    pub suggested_mutations: usize,
}

impl MutationStrategy {
    /// Build a mutation strategy from Bayesian scores + coverage data.
    /// Prioritizes symbols with low confidence and low coverage.
    pub fn build(
        scores: &BayesianScoreTable,
        coverage: &HashMap<u64, f32>,
        budget: usize,
    ) -> Self {
        let mut targets: Vec<_> = scores
            .scores
            .iter()
            .map(|(hash, score)| {
                let cov = coverage.get(hash).copied().unwrap_or(0.0);
                let priority = (1.0 - score.mean_confidence()) + (1.0 - cov as f64);
                let suggested = if score.variance() > 0.05 {
                    3 // High uncertainty → more mutations
                } else if cov < 0.5 {
                    2 // Low coverage → moderate mutations
                } else {
                    1
                };
                (priority, MutationTarget {
                    symbol_hash: *hash,
                    fqn: String::new(),
                    bayesian_confidence: score.mean_confidence(),
                    suggested_mutations: suggested,
                })
            })
            .collect();

        targets.sort_by(|a, b| b.0.partial_cmp(&a.0).unwrap_or(std::cmp::Ordering::Equal));

        let targets: Vec<_> = targets.into_iter()
            .take(budget)
            .map(|(_, t)| t)
            .collect();

        Self { targets, budget }
    }
}

// ─── 4. Speculative Validation ──────────────────────────────────────────
//
// Predict which tests are most likely to fail and run them first.
// Uses temporal history + Bayesian scores + change proximity.

/// A test predicted to be likely to fail.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct PredictedFailure {
    pub test_fqn: String,
    pub symbol_hash: u64,
    pub failure_probability: f64,
    pub reasons: Vec<String>,
}

/// Speculative test ordering based on failure likelihood.
pub struct SpeculativeValidator {
    /// Historical failure rates per test.
    pub test_failure_rates: HashMap<String, (u32, u32)>,
    /// Change proximity scores.
    pub change_proximity: HashMap<u64, f32>,
}

impl SpeculativeValidator {
    pub fn new() -> Self {
        Self {
            test_failure_rates: HashMap::new(),
            change_proximity: HashMap::new(),
        }
    }

    /// Record a test result for future prediction.
    pub fn record(&mut self, test_fqn: &str, passed: bool) {
        let entry = self.test_failure_rates
            .entry(test_fqn.to_string())
            .or_insert((0, 0));
        if passed {
            entry.0 += 1;
        } else {
            entry.1 += 1;
        }
    }

    /// Predict failure probability for a test based on historical data
    /// and proximity to changed code.
    pub fn predict_failure(
        &self,
        test_fqn: &str,
        covered_symbols: &[u64],
        scores: &BayesianScoreTable,
    ) -> f64 {
        // Base rate from history
        let historical_rate = self.test_failure_rates
            .get(test_fqn)
            .map(|(pass, fail)| {
                let total = pass + fail;
                if total == 0 { 0.1 } else { *fail as f64 / total as f64 }
            })
            .unwrap_or(0.1);

        // Proximity to low-confidence code
        let avg_confidence = if covered_symbols.is_empty() {
            1.0
        } else {
            let sum: f64 = covered_symbols
                .iter()
                .filter_map(|h| scores.scores.get(h))
                .map(|s| s.mean_confidence())
                .sum();
            sum / covered_symbols.len() as f64
        };

        // Change proximity boost
        let change_boost = covered_symbols
            .iter()
            .filter_map(|h| self.change_proximity.get(h))
            .max_by(|a, b| a.partial_cmp(b).unwrap_or(std::cmp::Ordering::Equal))
            .copied()
            .unwrap_or(0.0) as f64;

        // Combined probability (not a rigorous model, but practically effective)
        let combined = historical_rate * 0.3
            + (1.0 - avg_confidence) * 0.4
            + change_boost * 0.3;

        combined.clamp(0.0, 1.0)
    }

    /// Rank tests by predicted failure probability (most likely to fail first).
    pub fn rank_tests(
        &self,
        tests: &[(String, Vec<u64>)],
        scores: &BayesianScoreTable,
    ) -> Vec<PredictedFailure> {
        let mut predictions: Vec<_> = tests
            .iter()
            .map(|(fqn, covered)| {
                let prob = self.predict_failure(fqn, covered, scores);
                PredictedFailure {
                    test_fqn: fqn.clone(),
                    symbol_hash: covered.first().copied().unwrap_or(0),
                    failure_probability: prob,
                    reasons: Vec::new(),
                }
            })
            .collect();

        predictions.sort_by(|a, b| {
            b.failure_probability.partial_cmp(&a.failure_probability)
                .unwrap_or(std::cmp::Ordering::Equal)
        });
        predictions
    }
}

impl Default for SpeculativeValidator {
    fn default() -> Self {
        Self::new()
    }
}

// ─── Unified Accuracy Engine ────────────────────────────────────────────

/// The unified accuracy engine that orchestrates all four techniques.
pub struct AccuracyEngine {
    pub scores: parking_lot::RwLock<BayesianScoreTable>,
    pub validator: parking_lot::RwLock<SpeculativeValidator>,
    path: std::path::PathBuf,
}

impl AccuracyEngine {
    pub fn open(dir: &std::path::Path) -> Self {
        let _ = std::fs::create_dir_all(dir);
        let scores_path = dir.join("bayesian-scores.json");
        let scores = if scores_path.exists() {
            std::fs::read_to_string(&scores_path)
                .ok()
                .and_then(|s| serde_json::from_str(&s).ok())
                .unwrap_or_default()
        } else {
            BayesianScoreTable::default()
        };

        Self {
            scores: parking_lot::RwLock::new(scores),
            validator: parking_lot::RwLock::new(SpeculativeValidator::new()),
            path: dir.to_path_buf(),
        }
    }

    /// Record a test observation: updates Bayesian scores and validator history.
    pub fn observe_test(&self, symbol_hash: u64, test_fqn: &str, passed: bool) {
        self.scores.write().observe_test(symbol_hash, passed);
        self.validator.write().record(test_fqn, passed);
    }

    /// Record a mutation result.
    pub fn observe_mutation(&self, symbol_hash: u64, killed: bool) {
        self.scores.write().observe_mutation(symbol_hash, killed);
    }

    /// Get confidence for a specific symbol.
    pub fn confidence(&self, symbol_hash: u64) -> f64 {
        self.scores.read().scores
            .get(&symbol_hash)
            .map(|s| s.mean_confidence())
            .unwrap_or(0.5)
    }

    /// Get the N least confident symbols.
    pub fn weakest_symbols(&self, n: usize) -> Vec<(u64, f64)> {
        self.scores.read().lowest_confidence(n)
    }

    /// Get the N most uncertain symbols.
    pub fn most_uncertain(&self, n: usize) -> Vec<(u64, f64)> {
        self.scores.read().most_uncertain(n)
    }

    /// Overall project confidence score (0.0 - 1.0).
    pub fn project_confidence(&self) -> f64 {
        self.scores.read().project_confidence()
    }

    /// Build a mutation strategy focused on the weakest areas.
    pub fn mutation_strategy(&self, coverage: &HashMap<u64, f32>, budget: usize) -> MutationStrategy {
        MutationStrategy::build(&self.scores.read(), coverage, budget)
    }

    /// Rank tests by predicted failure probability.
    pub fn rank_tests_by_failure_risk(
        &self,
        tests: &[(String, Vec<u64>)],
    ) -> Vec<PredictedFailure> {
        self.validator.read().rank_tests(tests, &self.scores.read())
    }

    /// Persist scores to disk.
    pub fn flush(&self) -> Result<(), String> {
        let scores = self.scores.read().clone();
        let json = serde_json::to_string_pretty(&scores)
            .map_err(|e| format!("serialize: {e}"))?;
        std::fs::write(self.path.join("bayesian-scores.json"), json)
            .map_err(|e| format!("write: {e}"))?;
        Ok(())
    }
}

fn now_ms() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as u64
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn bayesian_score_updates() {
        let mut score = BayesianScore::default_prior(42);
        assert!(score.mean_confidence() > 0.5);

        // 10 passing tests → high confidence
        for _ in 0..10 {
            score.observe(true);
        }
        assert!(score.mean_confidence() > 0.9);
        assert!(score.variance() < 0.01);

        // A failure drops confidence
        score.observe(false);
        let after_fail = score.mean_confidence();
        assert!(after_fail < 0.95);
    }

    #[test]
    fn surviving_mutant_is_strong_negative() {
        let mut score = BayesianScore::default_prior(42);
        for _ in 0..5 {
            score.observe(true);
        }
        let before = score.mean_confidence();

        score.observe_mutation(false); // Surviving mutant
        let after = score.mean_confidence();

        // Surviving mutant should significantly lower confidence
        assert!(after < before - 0.05);
    }

    #[test]
    fn mutation_strategy_prioritizes_weak_symbols() {
        let mut table = BayesianScoreTable::default();

        // Symbol A: well-tested
        for _ in 0..20 {
            table.observe_test(1, true);
        }

        // Symbol B: poorly tested
        table.observe_test(2, true);
        table.observe_test(2, false);

        let coverage = HashMap::from([(1, 0.9f32), (2, 0.2f32)]);
        let strategy = MutationStrategy::build(&table, &coverage, 10);

        // Symbol B should be prioritized
        assert!(!strategy.targets.is_empty());
        assert_eq!(strategy.targets[0].symbol_hash, 2);
    }

    #[test]
    fn speculative_validator_ranks_by_risk() {
        let mut validator = SpeculativeValidator::new();
        // test_a: always passes
        for _ in 0..10 {
            validator.record("test_a", true);
        }
        // test_b: flaky
        for _ in 0..5 {
            validator.record("test_b", true);
        }
        for _ in 0..5 {
            validator.record("test_b", false);
        }

        let table = BayesianScoreTable::default();
        let tests = vec![
            ("test_a".to_string(), vec![1]),
            ("test_b".to_string(), vec![2]),
        ];

        let ranked = validator.rank_tests(&tests, &table);
        assert_eq!(ranked[0].test_fqn, "test_b");
    }
}
