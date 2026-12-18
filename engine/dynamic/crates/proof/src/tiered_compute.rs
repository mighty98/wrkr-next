//! Tiered compute engine for wrkr.
//!
//! Operates on the principle that 80% of analysis can be done cheaply
//! (deterministic graph analysis), 15% needs moderate compute (heuristic
//! matching), and only 5% requires expensive LLM calls.
//!
//! Key innovations:
//! - **Incremental-first**: only recompute what changed
//! - **Speculative pre-computation**: predict what the user will need next
//! - **Budget-aware execution**: skip expensive steps when budget is tight
//! - **Cache-cascade**: results flow from fast tiers to slow tiers as context

use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::time::{Duration, Instant};

/// Compute tiers, ordered by cost (cheap → expensive).
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize, Deserialize)]
pub enum ComputeTier {
    /// Free: in-memory graph lookups, cached results.
    /// Latency: <1ms.
    Graph,
    /// Cheap: deterministic analysis (AST, edge traversal, cochange).
    /// Latency: 1-50ms.
    Deterministic,
    /// Moderate: heuristic matching, pattern recognition, fuzzy search.
    /// Latency: 50-500ms.
    Heuristic,
    /// Expensive: LLM inference, mutation testing, symbolic execution.
    /// Latency: 500ms-30s.
    LLM,
    /// Very expensive: full test suite execution, fuzzing campaigns.
    /// Latency: 30s-5min.
    External,
}

impl ComputeTier {
    pub fn cost_multiplier(&self) -> f64 {
        match self {
            Self::Graph => 0.0,
            Self::Deterministic => 0.01,
            Self::Heuristic => 0.1,
            Self::LLM => 1.0,
            Self::External => 10.0,
        }
    }

    pub fn typical_latency_ms(&self) -> u64 {
        match self {
            Self::Graph => 1,
            Self::Deterministic => 25,
            Self::Heuristic => 250,
            Self::LLM => 5000,
            Self::External => 60000,
        }
    }
}

/// A compute budget that tracks spending across tiers.
#[derive(Debug, Clone)]
pub struct ComputeBudget {
    /// Maximum total cost units allowed.
    pub max_cost: f64,
    /// Spent so far.
    pub spent: f64,
    /// Maximum wall-clock time.
    pub max_duration: Duration,
    /// When execution started.
    pub started_at: Instant,
    /// Cost breakdown by tier.
    pub tier_costs: HashMap<ComputeTier, f64>,
    /// Time breakdown by tier.
    pub tier_durations: HashMap<ComputeTier, Duration>,
}

impl ComputeBudget {
    pub fn new(max_cost: f64, max_duration: Duration) -> Self {
        Self {
            max_cost,
            spent: 0.0,
            max_duration,
            started_at: Instant::now(),
            tier_costs: HashMap::new(),
            tier_durations: HashMap::new(),
        }
    }

    /// Default budget for interactive queries (cheap + fast).
    pub fn interactive() -> Self {
        Self::new(10.0, Duration::from_secs(5))
    }

    /// Default budget for background analysis (moderate).
    pub fn background() -> Self {
        Self::new(100.0, Duration::from_secs(60))
    }

    /// Default budget for CI/full analysis (expensive allowed).
    pub fn ci() -> Self {
        Self::new(1000.0, Duration::from_secs(300))
    }

    /// Check if a tier is affordable.
    pub fn can_afford(&self, tier: ComputeTier) -> bool {
        self.spent + tier.cost_multiplier() <= self.max_cost
            && self.started_at.elapsed() < self.max_duration
    }

    /// Record spending on a tier.
    pub fn record(&mut self, tier: ComputeTier, duration: Duration) {
        let cost = tier.cost_multiplier();
        self.spent += cost;
        *self.tier_costs.entry(tier).or_default() += cost;
        *self.tier_durations.entry(tier).or_default() += duration;
    }

    /// Fraction of budget remaining.
    pub fn remaining_fraction(&self) -> f64 {
        (1.0 - self.spent / self.max_cost).max(0.0)
    }

    /// Time remaining.
    pub fn time_remaining(&self) -> Duration {
        self.max_duration.saturating_sub(self.started_at.elapsed())
    }

    /// Summary for telemetry.
    pub fn summary(&self) -> BudgetSummary {
        BudgetSummary {
            total_cost: self.spent,
            total_duration_ms: self.started_at.elapsed().as_millis() as u64,
            tier_breakdown: self.tier_costs.iter().map(|(k, v)| (format!("{k:?}"), *v)).collect(),
            budget_utilization: self.spent / self.max_cost,
        }
    }
}

#[derive(Debug, Clone, Serialize)]
pub struct BudgetSummary {
    pub total_cost: f64,
    pub total_duration_ms: u64,
    pub tier_breakdown: HashMap<String, f64>,
    pub budget_utilization: f64,
}

// ─── Speculative Pre-computation ────────────────────────────────────────

/// D4: Bounded speculative cache with LRU eviction and transition pruning.
///
/// Predicts what the user will need next and pre-computes it.
/// Uses a simple Markov chain on user action sequences.
/// Cache is bounded to `max_entries` with LRU eviction.
/// Transition table is periodically pruned to remove low-frequency entries.
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct SpeculativeCache {
    /// action_A → { action_B: count } transition frequencies
    pub transitions: HashMap<String, HashMap<String, u32>>,
    /// Cached pre-computed results (bounded LRU)
    #[serde(skip)]
    pub cache: HashMap<String, CachedResult>,
    /// LRU order: most recently accessed at the back
    #[serde(skip)]
    cache_order: Vec<String>,
    /// Maximum number of cached entries
    #[serde(skip)]
    max_entries: usize,
    /// Last observed action
    pub last_action: Option<String>,
}

#[derive(Debug, Clone)]
pub struct CachedResult {
    pub key: String,
    pub value: serde_json::Value,
    pub computed_at: Instant,
    pub tier: ComputeTier,
}

/// Default max cache entries
const DEFAULT_MAX_CACHE_ENTRIES: usize = 512;

impl SpeculativeCache {
    pub fn new() -> Self {
        Self {
            max_entries: DEFAULT_MAX_CACHE_ENTRIES,
            ..Default::default()
        }
    }

    pub fn with_capacity(max_entries: usize) -> Self {
        Self {
            max_entries,
            ..Default::default()
        }
    }

    /// Record a user action to update transition probabilities.
    pub fn observe_action(&mut self, action: &str) {
        if let Some(ref prev) = self.last_action {
            *self.transitions
                .entry(prev.clone())
                .or_default()
                .entry(action.to_string())
                .or_default() += 1;
        }
        self.last_action = Some(action.to_string());
    }

    /// Predict the next most likely actions (top N).
    pub fn predict_next(&self, n: usize) -> Vec<(String, f64)> {
        let Some(ref last) = self.last_action else {
            return Vec::new();
        };
        let Some(transitions) = self.transitions.get(last) else {
            return Vec::new();
        };

        let total: u32 = transitions.values().sum();
        if total == 0 {
            return Vec::new();
        }

        let mut predictions: Vec<_> = transitions
            .iter()
            .map(|(action, count)| (action.clone(), *count as f64 / total as f64))
            .collect();
        predictions.sort_by(|a, b| b.1.partial_cmp(&a.1).unwrap_or(std::cmp::Ordering::Equal));
        predictions.truncate(n);
        predictions
    }

    /// Store a pre-computed result with LRU eviction.
    pub fn put(&mut self, key: String, value: serde_json::Value, tier: ComputeTier) {
        if self.cache.contains_key(&key) {
            self.cache_order.retain(|k| k != &key);
        } else {
            while self.cache.len() >= self.max_entries {
                if let Some(oldest_key) = self.cache_order.first().cloned() {
                    self.cache.remove(&oldest_key);
                    self.cache_order.remove(0);
                } else {
                    break;
                }
            }
        }

        self.cache.insert(key.clone(), CachedResult {
            key: key.clone(),
            value,
            computed_at: Instant::now(),
            tier,
        });
        self.cache_order.push(key);
    }

    /// Get a cached result if fresh enough, promoting to MRU position.
    pub fn get(&mut self, key: &str, max_age: Duration) -> Option<&serde_json::Value> {
        let fresh = self.cache.get(key)
            .filter(|r| r.computed_at.elapsed() < max_age)
            .is_some();

        if fresh {
            self.cache_order.retain(|k| k != key);
            self.cache_order.push(key.to_string());
            self.cache.get(key).map(|r| &r.value)
        } else {
            None
        }
    }

    /// Evict stale entries.
    pub fn evict_stale(&mut self, max_age: Duration) {
        self.cache.retain(|_, v| v.computed_at.elapsed() < max_age);
        let live_keys: std::collections::HashSet<&String> = self.cache.keys().collect();
        self.cache_order.retain(|k| live_keys.contains(k));
    }

    /// Prune transition table: remove entries with count < min_count.
    /// Prevents unbounded growth of the Markov transition table.
    pub fn prune_transitions(&mut self, min_count: u32) {
        for (_, targets) in self.transitions.iter_mut() {
            targets.retain(|_, count| *count >= min_count);
        }
        self.transitions.retain(|_, targets| !targets.is_empty());
    }

    /// Estimated savings from cache hits.
    pub fn savings_estimate(&self) -> f64 {
        self.cache.values()
            .map(|r| r.tier.cost_multiplier())
            .sum()
    }

    pub fn cache_len(&self) -> usize {
        self.cache.len()
    }
}

// ─── Incremental Computation ────────────────────────────────────────────

/// Tracks what has been computed and what needs recomputation.
#[derive(Debug, Clone, Default)]
pub struct IncrementalTracker {
    /// symbol_hash → generation when last computed
    pub computed_at_gen: HashMap<u64, u64>,
    /// Current graph generation
    pub current_gen: u64,
}

impl IncrementalTracker {
    pub fn new(current_gen: u64) -> Self {
        Self {
            computed_at_gen: HashMap::new(),
            current_gen,
        }
    }

    /// Mark a symbol as computed at the current generation.
    pub fn mark_computed(&mut self, hash: u64) {
        self.computed_at_gen.insert(hash, self.current_gen);
    }

    /// Check if a symbol needs recomputation.
    pub fn needs_recompute(&self, hash: u64) -> bool {
        self.computed_at_gen
            .get(&hash)
            .map(|g| *g < self.current_gen)
            .unwrap_or(true)
    }

    /// Get all symbols that need recomputation.
    pub fn stale_symbols(&self, all_hashes: &[u64]) -> Vec<u64> {
        all_hashes
            .iter()
            .filter(|h| self.needs_recompute(**h))
            .copied()
            .collect()
    }

    /// Update the current generation.
    pub fn advance_generation(&mut self, new_gen: u64) {
        self.current_gen = new_gen;
    }

    /// Fraction of symbols that are fresh.
    pub fn freshness(&self, total: usize) -> f64 {
        if total == 0 {
            return 1.0;
        }
        let fresh = self.computed_at_gen
            .values()
            .filter(|g| **g >= self.current_gen)
            .count();
        fresh as f64 / total as f64
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn budget_tracking() {
        let mut budget = ComputeBudget::interactive();
        assert!(budget.can_afford(ComputeTier::Graph));
        assert!(budget.can_afford(ComputeTier::Deterministic));
        assert!(budget.can_afford(ComputeTier::Heuristic));

        budget.record(ComputeTier::LLM, Duration::from_secs(2));
        budget.record(ComputeTier::LLM, Duration::from_secs(2));
        budget.record(ComputeTier::LLM, Duration::from_secs(2));
        // 3 LLM calls = 3.0 cost, still under 10.0
        assert!(budget.can_afford(ComputeTier::Heuristic));
    }

    #[test]
    fn speculative_cache_predictions() {
        let mut cache = SpeculativeCache::new();
        for _ in 0..10 {
            cache.observe_action("edit_file");
            cache.observe_action("run_tests");
        }
        for _ in 0..3 {
            cache.observe_action("edit_file");
            cache.observe_action("commit");
        }

        cache.observe_action("edit_file");
        let predictions = cache.predict_next(3);
        assert!(!predictions.is_empty());
        assert_eq!(predictions[0].0, "run_tests");
    }

    #[test]
    fn incremental_tracker() {
        let mut tracker = IncrementalTracker::new(1);
        tracker.mark_computed(42);
        assert!(!tracker.needs_recompute(42));

        tracker.advance_generation(2);
        assert!(tracker.needs_recompute(42));

        tracker.mark_computed(42);
        assert!(!tracker.needs_recompute(42));
    }
}
