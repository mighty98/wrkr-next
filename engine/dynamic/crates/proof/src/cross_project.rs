//! Cross-Project Pattern Transfer (Layer 6)
//!
//! When a user solves an architectural problem in project A, wrkr
//! remembers the pattern and surfaces it in project B when similar
//! challenges appear. Stored in UserMemory (cross-project).

use serde::{Deserialize, Serialize};
use std::collections::HashMap;

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ArchPattern {
    pub name: String,
    pub description: String,
    pub source_project: String,
    pub tags: Vec<String>,
    pub confidence: f32,
    pub times_used: u32,
    pub timestamp_ms: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
pub struct CrossProjectTransfer {
    pub patterns: Vec<ArchPattern>,
    pub version: u32,
}

impl CrossProjectTransfer {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn record_pattern(&mut self, name: &str, desc: &str, project: &str, tags: Vec<String>) {
        let existing = self.patterns.iter_mut().find(|p| p.name == name);
        if let Some(p) = existing {
            p.times_used += 1;
            p.confidence = (p.confidence + 0.1).min(0.99);
            p.description = desc.to_string();
        } else {
            self.patterns.push(ArchPattern {
                name: name.to_string(),
                description: desc.to_string(),
                source_project: project.to_string(),
                tags,
                confidence: 0.5,
                times_used: 1,
                timestamp_ms: now_ms(),
            });
        }
        self.version += 1;
    }

    pub fn find_relevant(&self, query: &str, current_project: &str, limit: usize) -> Vec<&ArchPattern> {
        let q = query.to_lowercase();
        let mut hits: Vec<&ArchPattern> = self.patterns.iter()
            .filter(|p| p.source_project != current_project)
            .filter(|p| {
                p.name.to_lowercase().contains(&q)
                    || p.description.to_lowercase().contains(&q)
                    || p.tags.iter().any(|t| t.to_lowercase().contains(&q))
            })
            .collect();
        hits.sort_by(|a, b| b.confidence.partial_cmp(&a.confidence).unwrap_or(std::cmp::Ordering::Equal));
        hits.truncate(limit);
        hits
    }

    pub fn find_by_tags(&self, tags: &[String], current_project: &str, limit: usize) -> Vec<&ArchPattern> {
        let mut hits: Vec<(&ArchPattern, usize)> = self.patterns.iter()
            .filter(|p| p.source_project != current_project)
            .map(|p| {
                let overlap = p.tags.iter().filter(|t| tags.contains(t)).count();
                (p, overlap)
            })
            .filter(|(_, overlap)| *overlap > 0)
            .collect();
        hits.sort_by(|a, b| b.1.cmp(&a.1));
        hits.truncate(limit);
        hits.into_iter().map(|(p, _)| p).collect()
    }
}

pub fn transfer_patterns(
    repo_observations: &[crate::memory::Observation],
    project_path: &str,
    transfer: &mut CrossProjectTransfer,
) {
    let mut tags = Vec::new();
    for obs in repo_observations {
        if obs.confidence < 0.7 { continue; }
        if obs.key.starts_with("framework_") {
            tags.push(obs.value.clone());
        }
        if obs.key.starts_with("style.") && obs.confidence >= 0.8 {
            transfer.record_pattern(
                &obs.key,
                &format!("{}: {}", obs.key, obs.value),
                project_path,
                tags.clone(),
            );
        }
    }
}

pub fn cross_project_memory_lines(
    transfer: &CrossProjectTransfer,
    query: &str,
    current_project: &str,
) -> Vec<String> {
    let relevant = transfer.find_relevant(query, current_project, 3);
    if relevant.is_empty() { return Vec::new(); }
    let mut lines = Vec::new();
    for p in relevant {
        lines.push(format!(
            "Pattern from {}: {} (confidence: {:.0}%, used {}x)",
            p.source_project, p.description, p.confidence * 100.0, p.times_used
        ));
    }
    lines
}

const TRANSFER_FILE: &str = "cross-project.json";

pub fn load_transfer() -> CrossProjectTransfer {
    let path = crate::memory::user_memory_dir().join(TRANSFER_FILE);
    match std::fs::read_to_string(&path) {
        Ok(content) => serde_json::from_str(&content).unwrap_or_default(),
        Err(_) => CrossProjectTransfer::default(),
    }
}

pub fn save_transfer(transfer: &CrossProjectTransfer) -> std::io::Result<()> {
    let dir = crate::memory::user_memory_dir();
    std::fs::create_dir_all(&dir)?;
    let path = dir.join(TRANSFER_FILE);
    let json = serde_json::to_string(transfer)
        .map_err(|e| std::io::Error::new(std::io::ErrorKind::Other, e))?;
    std::fs::write(&path, json)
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
    fn record_and_find() {
        let mut t = CrossProjectTransfer::new();
        t.record_pattern("caching", "Redis TTL-based cache", "/a", vec!["redis".into()]);
        let results = t.find_relevant("cache", "/b", 5);
        assert_eq!(results.len(), 1);
    }

    #[test]
    fn excludes_same_project() {
        let mut t = CrossProjectTransfer::new();
        t.record_pattern("caching", "Redis cache", "/a", vec!["cache".into()]);
        let results = t.find_relevant("cache", "/a", 5);
        assert!(results.is_empty());
    }
}
