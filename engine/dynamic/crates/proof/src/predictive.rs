//! Predictive Context Engine (Layer 4)
//!
//! Predicts what context the user will need before they ask,
//! based on: active branch, recently opened files, time patterns,
//! active Jira ticket, and co-change history.

use serde::{Deserialize, Serialize};
use std::collections::{HashMap, HashSet};
use std::path::Path;

/// A prediction of what context should be pre-warmed.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct PredictiveContext {
    /// Symbol hashes that should be pre-loaded
    pub predicted_symbols: Vec<u64>,
    /// File paths that are likely to be needed
    pub predicted_files: Vec<String>,
    /// Predicted intent for the next interaction
    pub predicted_intent: String,
    /// Confidence (0.0-1.0)
    pub confidence: f32,
    /// Explanation of why these were predicted
    pub reasons: Vec<String>,
}

/// Signals used for prediction.
#[derive(Debug, Clone, Default)]
pub struct PredictionSignals {
    pub active_files: Vec<u32>,
    pub recent_queries: Vec<String>,
    pub branch_name: Option<String>,
    pub active_ticket: Option<String>,
    pub time_hour: u8,
    pub recently_changed_symbols: Vec<u64>,
}

/// Generate predictive context based on available signals.
pub fn predict_context(
    signals: &PredictionSignals,
    graph: &wrkr_core::graph::Graph,
    cochange: &crate::cochange::CochangeMatrix,
    behavioral: &crate::behavioral::BehavioralProfile,
) -> PredictiveContext {
    let mut predicted_symbols: Vec<u64> = Vec::new();
    let mut predicted_files: Vec<String> = Vec::new();
    let mut reasons: Vec<String> = Vec::new();
    let mut confidence: f32 = 0.0;
    let mut seen: HashSet<u64> = HashSet::new();

    // Signal 1: Active files -> include their symbols and direct deps
    for &file_id in &signals.active_files {
        let syms = graph.symbols_in_file(file_id);
        for hash in syms {
            if seen.insert(hash) {
                predicted_symbols.push(hash);
            }
        }
        if let Some(path) = graph.file_path(file_id) {
            predicted_files.push(path);
        }
    }
    if !signals.active_files.is_empty() {
        confidence += 0.3;
        reasons.push("Active files in editor".to_string());
    }

    // Signal 2: Co-change patterns → if file A is open, include file B
    for file in &predicted_files.clone() {
        let cochanging = cochange.cochanging_files(file, 3);
        for (cf, count) in cochanging {
            if count >= 2 {
                if !predicted_files.contains(&cf) {
                    predicted_files.push(cf.clone());
                    reasons.push(format!("{} co-changes with {}", cf, file));
                }
            }
        }
    }

    // Signal 3: Recently changed symbols → include their co-changes
    for &hash in &signals.recently_changed_symbols {
        let cochanges = cochange.top_cochanges(hash, 5);
        for (co_hash, count) in cochanges {
            if count >= 2 && seen.insert(co_hash) {
                predicted_symbols.push(co_hash);
            }
        }
        if !signals.recently_changed_symbols.is_empty() {
            confidence += 0.2;
        }
    }

    // Signal 4: Branch name → infer intent
    let mut predicted_intent = "explore".to_string();
    if let Some(ref branch) = signals.branch_name {
        let lower = branch.to_lowercase();
        if lower.contains("fix") || lower.contains("bug") || lower.contains("hotfix") {
            predicted_intent = "bugfix".to_string();
            reasons.push(format!("Branch '{}' suggests bug fix", branch));
            confidence += 0.2;
        } else if lower.contains("feat") || lower.contains("feature") {
            predicted_intent = "feature".to_string();
            reasons.push(format!("Branch '{}' suggests new feature", branch));
            confidence += 0.15;
        } else if lower.contains("refactor") || lower.contains("cleanup") {
            predicted_intent = "refactor".to_string();
            reasons.push(format!("Branch '{}' suggests refactoring", branch));
            confidence += 0.15;
        } else if lower.contains("test") {
            predicted_intent = "test".to_string();
            reasons.push(format!("Branch '{}' suggests testing", branch));
            confidence += 0.15;
        }
    }

    // Signal 5: Behavioral patterns → boost topics user cares about
    let top_topics: Vec<_> = behavioral.topic_frequency.iter()
        .map(|(k, &v)| (k.clone(), v))
        .collect();
    if !top_topics.is_empty() {
        let max_count = top_topics.iter().map(|(_, c)| *c).max().unwrap_or(1);
        for (topic, count) in &top_topics {
            if *count > max_count / 2 {
                reasons.push(format!("User frequently asks about '{}'", topic));
            }
        }
    }

    // Signal 6: Time pattern → if user is active at certain hours, boost confidence
    let current_hour = signals.time_hour;
    if let Some(&activity) = behavioral.activity_hours.get(&current_hour) {
        if activity > 5 {
            confidence += 0.1;
            reasons.push(format!("High activity at hour {}", current_hour));
        }
    }

    // Cap confidence and truncate
    confidence = confidence.min(0.95);
    predicted_symbols.truncate(50);
    predicted_files.truncate(20);

    PredictiveContext {
        predicted_symbols,
        predicted_files,
        predicted_intent,
        confidence,
        reasons,
    }
}

/// Generate memory injection lines from predictions.
pub fn prediction_to_memory_lines(ctx: &PredictiveContext) -> Vec<String> {
    if ctx.confidence < 0.3 || ctx.reasons.is_empty() {
        return Vec::new();
    }

    let mut lines = Vec::new();
    lines.push(format!("Predicted intent: {} (confidence: {:.0}%)", ctx.predicted_intent, ctx.confidence * 100.0));

    if ctx.predicted_files.len() > 1 {
        let files: Vec<&str> = ctx.predicted_files.iter().take(5).map(|s| s.as_str()).collect();
        lines.push(format!("Likely relevant files: {}", files.join(", ")));
    }

    lines
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn predict_from_branch() {
        let signals = PredictionSignals {
            branch_name: Some("fix/auth-bypass".to_string()),
            ..Default::default()
        };
        let graph = wrkr_core::graph::Graph::new(64);
        let cochange = crate::cochange::CochangeMatrix::new();
        let behavioral = crate::behavioral::BehavioralProfile::default();

        let ctx = predict_context(&signals, &graph, &cochange, &behavioral);
        assert_eq!(ctx.predicted_intent, "bugfix");
        assert!(ctx.confidence > 0.0);
    }

    #[test]
    fn predict_empty_signals() {
        let signals = PredictionSignals::default();
        let graph = wrkr_core::graph::Graph::new(64);
        let cochange = crate::cochange::CochangeMatrix::new();
        let behavioral = crate::behavioral::BehavioralProfile::default();

        let ctx = predict_context(&signals, &graph, &cochange, &behavioral);
        assert_eq!(ctx.predicted_intent, "explore");
        assert_eq!(ctx.confidence, 0.0);
    }
}
