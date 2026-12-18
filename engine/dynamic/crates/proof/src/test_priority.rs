//! Test prioritization — rank tests by failure likelihood, run likely-to-fail first.
//!
//! Uses failure history, change proximity, execution time, and flakiness scores
//! to produce an optimal test execution order.

use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::path::Path;

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct TestPriorityConfig {
    pub failure_weight: f64,
    pub recency_weight: f64,
    pub proximity_weight: f64,
    pub speed_weight: f64,
    pub flaky_penalty: f64,
}

impl Default for TestPriorityConfig {
    fn default() -> Self {
        Self {
            failure_weight: 0.4,
            recency_weight: 0.2,
            proximity_weight: 0.25,
            speed_weight: 0.15,
            flaky_penalty: 0.3,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct PrioritizedTest {
    pub test_id: String,
    pub test_file: String,
    pub score: f64,
    pub reasons: Vec<PriorityReason>,
    pub estimated_duration_ms: u64,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub enum PriorityReason {
    RecentFailure { runs_ago: u32 },
    HighFailureRate { rate: f64 },
    CloseToChange { distance: u32 },
    Fast { duration_ms: u64 },
    Slow { duration_ms: u64 },
    Flaky { flake_rate: f64 },
    NewTest,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct TestHistory {
    pub entries: HashMap<String, TestRecord>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct TestRecord {
    pub test_id: String,
    pub runs: Vec<TestRun>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct TestRun {
    pub timestamp: u64,
    pub passed: bool,
    pub duration_ms: u64,
    pub commit: String,
}

impl TestHistory {
    pub fn load(project_root: &Path) -> Self {
        let path = project_root.join(".wrkr").join("test_history.json");
        if let Ok(content) = std::fs::read_to_string(&path) {
            if let Ok(history) = serde_json::from_str(&content) {
                return history;
            }
        }
        Self::default()
    }

    pub fn save(&self, project_root: &Path) -> Result<(), String> {
        let dir = project_root.join(".wrkr");
        let _ = std::fs::create_dir_all(&dir);
        let path = dir.join("test_history.json");
        let json = serde_json::to_string_pretty(self).map_err(|e| e.to_string())?;
        std::fs::write(&path, json).map_err(|e| e.to_string())
    }

    pub fn record_run(&mut self, test_id: &str, passed: bool, duration_ms: u64, commit: &str) {
        let record = self.entries.entry(test_id.to_string()).or_insert_with(|| TestRecord {
            test_id: test_id.to_string(),
            runs: Vec::new(),
        });

        record.runs.push(TestRun {
            timestamp: std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap_or_default()
                .as_secs(),
            passed,
            duration_ms,
            commit: commit.to_string(),
        });

        // Keep last 100 runs per test
        if record.runs.len() > 100 {
            record.runs.drain(0..record.runs.len() - 100);
        }
    }
}

/// Prioritize tests for execution. Returns them in optimal order (highest priority first).
pub fn prioritize(
    test_ids: &[String],
    history: &TestHistory,
    changed_files: &[String],
    config: &TestPriorityConfig,
) -> Vec<PrioritizedTest> {
    let mut results: Vec<PrioritizedTest> = test_ids.iter().map(|tid| {
        let mut score = 0.5; // base score
        let mut reasons = Vec::new();
        let mut est_duration = 1000u64; // default 1s

        if let Some(record) = history.entries.get(tid) {
            let recent_runs = &record.runs;

            // Failure rate
            if !recent_runs.is_empty() {
                let failures = recent_runs.iter().filter(|r| !r.passed).count();
                let failure_rate = failures as f64 / recent_runs.len() as f64;
                score += failure_rate * config.failure_weight;
                if failure_rate > 0.1 {
                    reasons.push(PriorityReason::HighFailureRate { rate: failure_rate });
                }
            }

            // Recent failure recency
            if let Some(last_fail_idx) = recent_runs.iter().rev().position(|r| !r.passed) {
                let runs_ago = last_fail_idx as u32;
                if runs_ago < 5 {
                    score += config.recency_weight * (1.0 - runs_ago as f64 / 5.0);
                    reasons.push(PriorityReason::RecentFailure { runs_ago });
                }
            }

            // Execution time
            if !recent_runs.is_empty() {
                let avg_duration: u64 = recent_runs.iter().map(|r| r.duration_ms).sum::<u64>()
                    / recent_runs.len() as u64;
                est_duration = avg_duration;
                if avg_duration < 500 {
                    score += config.speed_weight * 0.5;
                    reasons.push(PriorityReason::Fast { duration_ms: avg_duration });
                } else if avg_duration > 10000 {
                    score -= config.speed_weight * 0.3;
                    reasons.push(PriorityReason::Slow { duration_ms: avg_duration });
                }
            }

            // Flakiness detection (passed/failed alternating)
            if recent_runs.len() >= 4 {
                let alternations = recent_runs.windows(2)
                    .filter(|w| w[0].passed != w[1].passed)
                    .count();
                let flake_rate = alternations as f64 / (recent_runs.len() - 1) as f64;
                if flake_rate > 0.3 {
                    score -= config.flaky_penalty * flake_rate;
                    reasons.push(PriorityReason::Flaky { flake_rate });
                }
            }
        } else {
            // New test — run it with medium-high priority
            score += 0.3;
            reasons.push(PriorityReason::NewTest);
        }

        // Proximity to changed files
        let test_file = tid.split("::").next().unwrap_or(tid);
        let proximity = compute_proximity(test_file, changed_files);
        if proximity > 0 {
            let prox_score = 1.0 / proximity as f64;
            score += prox_score * config.proximity_weight;
            reasons.push(PriorityReason::CloseToChange { distance: proximity });
        }

        PrioritizedTest {
            test_id: tid.clone(),
            test_file: test_file.to_string(),
            score,
            reasons,
            estimated_duration_ms: est_duration,
        }
    }).collect();

    results.sort_by(|a, b| b.score.partial_cmp(&a.score).unwrap_or(std::cmp::Ordering::Equal));
    results
}

fn compute_proximity(test_file: &str, changed_files: &[String]) -> u32 {
    let test_parts: Vec<&str> = test_file.split('/').collect();

    let mut best = 0u32;
    for changed in changed_files {
        let parts: Vec<&str> = changed.split('/').collect();
        let shared = test_parts.iter().zip(parts.iter())
            .take_while(|(a, b)| a == b)
            .count();
        best = best.max(shared as u32);
    }
    best
}

/// Estimate total execution time for the prioritized set.
pub fn estimate_total_time(tests: &[PrioritizedTest]) -> Duration {
    let ms: u64 = tests.iter().map(|t| t.estimated_duration_ms).sum();
    Duration::from_millis(ms)
}

use std::time::Duration;

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn new_tests_get_priority() {
        let tests = vec!["new_test::test_foo".to_string()];
        let history = TestHistory::default();
        let config = TestPriorityConfig::default();
        let result = prioritize(&tests, &history, &[], &config);
        assert_eq!(result.len(), 1);
        assert!(result[0].reasons.contains(&PriorityReason::NewTest));
        assert!(result[0].score > 0.5);
    }

    #[test]
    fn failing_tests_rank_higher() {
        let mut history = TestHistory::default();
        history.record_run("a::pass", true, 100, "abc");
        history.record_run("a::pass", true, 100, "def");
        history.record_run("b::fail", false, 100, "abc");
        history.record_run("b::fail", false, 100, "def");

        let tests = vec!["a::pass".into(), "b::fail".into()];
        let config = TestPriorityConfig::default();
        let result = prioritize(&tests, &history, &[], &config);
        assert_eq!(result[0].test_id, "b::fail");
    }

    #[test]
    fn proximity_boosts_score() {
        let prox = compute_proximity("src/auth/test_login.rs", &["src/auth/login.rs".into()]);
        assert_eq!(prox, 2); // "src" + "auth" shared
    }
}
