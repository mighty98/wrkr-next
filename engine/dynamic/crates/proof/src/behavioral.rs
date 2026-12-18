//! Behavioral Learning Engine (Layer 3)
//!
//! Learns from user interactions over time:
//! - Topic frequency (what users ask about most)
//! - Rejection patterns (when users rewrite LLM output)
//! - Tolerance thresholds (which warnings users dismiss vs fix)
//! - Structural preferences (function size, style deviations)

use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::path::{Path, PathBuf};

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct InteractionSignal {
    pub kind: SignalKind,
    pub topic: String,
    pub timestamp_ms: u64,
    pub metadata: HashMap<String, String>,
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
pub enum SignalKind {
    Query,
    CodeAccepted,
    CodeRejected,
    IssueDismissed,
    IssueFixed,
    FileOpened,
    ToolUsed,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
pub struct BehavioralProfile {
    pub topic_frequency: HashMap<String, u32>,
    pub category_tolerance: HashMap<String, (u32, u32)>,
    pub rejection_patterns: Vec<RejectionPattern>,
    pub tool_usage: HashMap<String, u32>,
    pub activity_hours: HashMap<u8, u32>,
    pub file_access_frequency: HashMap<String, u32>,
    pub version: u32,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct RejectionPattern {
    pub pattern: String,
    pub count: u32,
    pub last_seen_ms: u64,
}

pub struct BehavioralLearner {
    pub profile: BehavioralProfile,
}

impl BehavioralLearner {
    pub fn new(profile: BehavioralProfile) -> Self {
        Self { profile }
    }

    pub fn process_signal(&mut self, signal: InteractionSignal) {
        let hour = ((signal.timestamp_ms / 1000 / 3600) % 24) as u8;
        *self.profile.activity_hours.entry(hour).or_default() += 1;

        match signal.kind {
            SignalKind::Query => {
                *self.profile.topic_frequency.entry(signal.topic.clone()).or_default() += 1;
            }
            SignalKind::CodeAccepted => {}
            SignalKind::CodeRejected => {
                let existing = self.profile.rejection_patterns.iter_mut()
                    .find(|p| p.pattern == signal.topic);
                if let Some(p) = existing {
                    p.count += 1;
                    p.last_seen_ms = signal.timestamp_ms;
                } else {
                    self.profile.rejection_patterns.push(RejectionPattern {
                        pattern: signal.topic.clone(),
                        count: 1,
                        last_seen_ms: signal.timestamp_ms,
                    });
                }
            }
            SignalKind::IssueDismissed => {
                let entry = self.profile.category_tolerance.entry(signal.topic.clone()).or_insert((0, 0));
                entry.0 += 1;
            }
            SignalKind::IssueFixed => {
                let entry = self.profile.category_tolerance.entry(signal.topic.clone()).or_insert((0, 0));
                entry.1 += 1;
            }
            SignalKind::FileOpened => {
                *self.profile.file_access_frequency.entry(signal.topic.clone()).or_default() += 1;
            }
            SignalKind::ToolUsed => {
                *self.profile.tool_usage.entry(signal.topic.clone()).or_default() += 1;
            }
        }
        self.profile.version += 1;
    }

    pub fn top_topics(&self, limit: usize) -> Vec<(String, u32)> {
        let mut sorted: Vec<_> = self.profile.topic_frequency.iter()
            .map(|(k, &v)| (k.clone(), v))
            .collect();
        sorted.sort_by(|a, b| b.1.cmp(&a.1));
        sorted.truncate(limit);
        sorted
    }

    pub fn tolerated_categories(&self) -> Vec<String> {
        self.profile.category_tolerance.iter()
            .filter(|&(_, (dismissed, fixed))| *dismissed > *fixed && *dismissed >= 3)
            .map(|(k, _)| k.clone())
            .collect()
    }

    pub fn strict_categories(&self) -> Vec<String> {
        self.profile.category_tolerance.iter()
            .filter(|&(_, (dismissed, fixed))| *fixed > *dismissed)
            .map(|(k, _)| k.clone())
            .collect()
    }

    pub fn active_rejections(&self, min_count: u32) -> Vec<&RejectionPattern> {
        self.profile.rejection_patterns.iter()
            .filter(|p| p.count >= min_count)
            .collect()
    }

    pub fn topic_weight(&self, topic: &str) -> f32 {
        let count = self.profile.topic_frequency.get(topic).copied().unwrap_or(0);
        let max = self.profile.topic_frequency.values().max().copied().unwrap_or(1);
        if max == 0 { return 1.0; }
        1.0 + (count as f32 / max as f32) * 2.0
    }

    pub fn to_memory_lines(&self) -> Vec<String> {
        let mut lines = Vec::new();

        let top = self.top_topics(5);
        if !top.is_empty() {
            let topics: Vec<String> = top.iter().map(|(t, c)| format!("{} ({}x)", t, c)).collect();
            lines.push(format!("Frequent topics: {}", topics.join(", ")));
        }

        let tolerated = self.tolerated_categories();
        if !tolerated.is_empty() {
            lines.push(format!("Tolerated (often dismissed): {}", tolerated.join(", ")));
        }

        let strict = self.strict_categories();
        if !strict.is_empty() {
            lines.push(format!("Strict (always fixed): {}", strict.join(", ")));
        }

        let rejections = self.active_rejections(2);
        if !rejections.is_empty() {
            let patterns: Vec<String> = rejections.iter()
                .map(|r| format!("{} ({}x)", r.pattern, r.count))
                .collect();
            lines.push(format!("User rejects: {}", patterns.join(", ")));
        }

        lines
    }
}

const BEHAVIORAL_FILE: &str = ".wrkr/behavioral.json";

pub fn behavioral_path(project_root: &Path) -> PathBuf {
    project_root.join(BEHAVIORAL_FILE)
}

pub fn load_behavioral(project_root: &Path) -> BehavioralProfile {
    let path = behavioral_path(project_root);
    match std::fs::read_to_string(&path) {
        Ok(content) => serde_json::from_str(&content).unwrap_or_default(),
        Err(_) => BehavioralProfile::default(),
    }
}

pub fn save_behavioral(project_root: &Path, profile: &BehavioralProfile) -> std::io::Result<()> {
    let path = behavioral_path(project_root);
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent)?;
    }
    let json = serde_json::to_string(profile)
        .map_err(|e| std::io::Error::new(std::io::ErrorKind::Other, e))?;
    std::fs::write(&path, json)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn now_ms() -> u64 {
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap_or_default()
            .as_millis() as u64
    }

    #[test]
    fn topic_frequency() {
        let mut learner = BehavioralLearner::new(BehavioralProfile::default());
        for _ in 0..5 {
            learner.process_signal(InteractionSignal {
                kind: SignalKind::Query,
                topic: "performance".to_string(),
                timestamp_ms: now_ms(),
                metadata: HashMap::new(),
            });
        }
        let top = learner.top_topics(2);
        assert_eq!(top[0].0, "performance");
        assert_eq!(top[0].1, 5);
    }

    #[test]
    fn tolerance_tracking() {
        let mut learner = BehavioralLearner::new(BehavioralProfile::default());
        for _ in 0..5 {
            learner.process_signal(InteractionSignal {
                kind: SignalKind::IssueDismissed,
                topic: "complexity".to_string(),
                timestamp_ms: now_ms(),
                metadata: HashMap::new(),
            });
        }
        assert!(learner.tolerated_categories().contains(&"complexity".to_string()));
    }
}
