//! Persistent memory system for wrkr.
//!
//! Three tiers of memory that allow wrkr to learn and improve over time:
//!
//! 1. **Repo memory** (`.wrkr/memory.json`) — patterns specific to this project
//! 2. **User memory** (`~/.wrkr/user-memory.json`) — patterns across all user projects
//! 3. **Org memory** (shared path or cloud) — patterns across the organization
//!
//! Memory stores:
//! - Finding suppressions (user dismissed / suppressed findings)
//! - False positive patterns (finding X in context Y is always FP)
//! - Behavioral observations (this codebase always uses framework X)
//! - Fix patterns (when wrkr reports CWE-89, user adds parameterized query)

use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::path::{Path, PathBuf};

/// A suppression rule: ignore a specific finding pattern.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq, Hash)]
pub struct Suppression {
    pub rule_id: String,
    pub file_pattern: Option<String>,
    pub line: Option<u32>,
    pub reason: String,
    pub scope: SuppressionScope,
    pub created_ms: u64,
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq, Hash)]
pub enum SuppressionScope {
    Line,
    File,
    Project,
    User,
    Org,
}

/// A recorded user action on a finding.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct FindingAction {
    pub rule_id: String,
    pub file: String,
    pub line: u32,
    pub action: Action,
    pub timestamp_ms: u64,
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize)]
pub enum Action {
    Fixed,
    Dismissed,
    Suppressed,
    Acknowledged,
}

/// Observation about the codebase, learned over time.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Observation {
    pub key: String,
    pub value: String,
    pub confidence: f32,
    pub observations_count: u32,
}

/// Per-repository memory.
#[derive(Debug, Clone, Serialize, Deserialize, Default)]
pub struct RepoMemory {
    pub suppressions: Vec<Suppression>,
    pub actions: Vec<FindingAction>,
    pub observations: Vec<Observation>,
    pub false_positive_patterns: Vec<FalsePositivePattern>,
    pub version: u32,
}

/// Per-user memory (across all projects).
#[derive(Debug, Clone, Serialize, Deserialize, Default)]
pub struct UserMemory {
    pub suppressions: Vec<Suppression>,
    pub observations: Vec<Observation>,
    pub project_stats: HashMap<String, ProjectStats>,
    pub preferences: UserPreferences,
    pub version: u32,
}

/// Statistics about a project the user has worked on.
#[derive(Debug, Clone, Serialize, Deserialize, Default)]
pub struct ProjectStats {
    pub path: String,
    pub last_analyzed_ms: u64,
    pub total_findings: u32,
    pub findings_fixed: u32,
    pub findings_suppressed: u32,
    pub frameworks_detected: Vec<String>,
}

/// User preferences learned from behavior.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct UserPreferences {
    pub severity_overrides: HashMap<String, String>,
    pub preferred_fix_patterns: Vec<String>,
    pub dismissed_categories: Vec<String>,
}

impl Default for UserPreferences {
    fn default() -> Self {
        Self {
            severity_overrides: HashMap::new(),
            preferred_fix_patterns: Vec::new(),
            dismissed_categories: Vec::new(),
        }
    }
}

/// A pattern that has been confirmed as a false positive.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct FalsePositivePattern {
    pub rule_id: String,
    pub context_pattern: String,
    pub dismiss_count: u32,
    pub confidence: f32,
}

// ─── Loading and saving ────────────────────────────────────────────────────

const REPO_MEMORY_FILE: &str = ".wrkr/memory.json";
const USER_MEMORY_FILE: &str = "user-memory.json";

pub fn repo_memory_path(project_root: &Path) -> PathBuf {
    project_root.join(REPO_MEMORY_FILE)
}

pub fn user_memory_dir() -> PathBuf {
    dirs::home_dir()
        .unwrap_or_else(|| PathBuf::from("."))
        .join(".wrkr")
}

pub fn user_memory_path() -> PathBuf {
    user_memory_dir().join(USER_MEMORY_FILE)
}

pub fn load_repo_memory(project_root: &Path) -> RepoMemory {
    let path = repo_memory_path(project_root);
    match std::fs::read_to_string(&path) {
        Ok(content) => serde_json::from_str(&content).unwrap_or_default(),
        Err(_) => RepoMemory::default(),
    }
}

pub fn save_repo_memory(project_root: &Path, memory: &RepoMemory) -> std::io::Result<()> {
    let path = repo_memory_path(project_root);
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent)?;
    }
    let json = serde_json::to_string_pretty(memory)
        .map_err(|e| std::io::Error::new(std::io::ErrorKind::Other, e))?;
    std::fs::write(&path, json)
}

pub fn load_user_memory() -> UserMemory {
    let path = user_memory_path();
    match std::fs::read_to_string(&path) {
        Ok(content) => serde_json::from_str(&content).unwrap_or_default(),
        Err(_) => UserMemory::default(),
    }
}

pub fn save_user_memory(memory: &UserMemory) -> std::io::Result<()> {
    let dir = user_memory_dir();
    std::fs::create_dir_all(&dir)?;
    let path = dir.join(USER_MEMORY_FILE);
    let json = serde_json::to_string_pretty(memory)
        .map_err(|e| std::io::Error::new(std::io::ErrorKind::Other, e))?;
    std::fs::write(&path, json)
}

// ─── Memory operations ─────────────────────────────────────────────────────

impl RepoMemory {
    pub fn record_action(&mut self, action: FindingAction) {
        // If this is a dismiss/suppress, auto-create a false positive pattern
        // after N dismissals of the same rule+context
        if matches!(action.action, Action::Dismissed | Action::Suppressed) {
            let key = action.rule_id.clone();
            let existing = self.false_positive_patterns.iter_mut()
                .find(|p| p.rule_id == key);
            if let Some(pattern) = existing {
                pattern.dismiss_count += 1;
                pattern.confidence = (pattern.dismiss_count as f32 / (pattern.dismiss_count as f32 + 2.0)).min(0.95);
            } else {
                self.false_positive_patterns.push(FalsePositivePattern {
                    rule_id: key,
                    context_pattern: action.file.clone(),
                    dismiss_count: 1,
                    confidence: 0.3,
                });
            }
        }

        self.actions.push(action);
        self.version += 1;
    }

    pub fn add_suppression(&mut self, suppression: Suppression) {
        if !self.suppressions.contains(&suppression) {
            self.suppressions.push(suppression);
            self.version += 1;
        }
    }

    pub fn is_suppressed(&self, rule_id: &str, file: &str, line: u32) -> bool {
        self.suppressions.iter().any(|s| {
            if s.rule_id != rule_id { return false; }
            match s.scope {
                SuppressionScope::Line => {
                    s.file_pattern.as_deref() == Some(file) && s.line == Some(line)
                }
                SuppressionScope::File => {
                    s.file_pattern.as_deref() == Some(file)
                }
                SuppressionScope::Project | SuppressionScope::User | SuppressionScope::Org => true,
            }
        })
    }

    pub fn observe(&mut self, key: &str, value: &str) {
        if let Some(obs) = self.observations.iter_mut().find(|o| o.key == key) {
            obs.observations_count += 1;
            obs.confidence = (obs.observations_count as f32 / (obs.observations_count as f32 + 3.0)).min(0.99);
            if obs.value != value {
                obs.value = value.to_string();
            }
        } else {
            self.observations.push(Observation {
                key: key.to_string(),
                value: value.to_string(),
                confidence: 0.5,
                observations_count: 1,
            });
        }
    }
}

impl UserMemory {
    pub fn update_project_stats(&mut self, project_path: &str, stats: ProjectStats) {
        self.project_stats.insert(project_path.to_string(), stats);
        self.version += 1;
    }

    pub fn add_suppression(&mut self, suppression: Suppression) {
        if !self.suppressions.contains(&suppression) {
            self.suppressions.push(suppression);
            self.version += 1;
        }
    }

    pub fn is_suppressed(&self, rule_id: &str) -> bool {
        self.suppressions.iter().any(|s| s.rule_id == rule_id)
    }

    pub fn common_frameworks(&self) -> Vec<String> {
        let mut counts: HashMap<String, u32> = HashMap::new();
        for stats in self.project_stats.values() {
            for fw in &stats.frameworks_detected {
                *counts.entry(fw.clone()).or_default() += 1;
            }
        }
        let mut sorted: Vec<_> = counts.into_iter().collect();
        sorted.sort_by(|a, b| b.1.cmp(&a.1));
        sorted.into_iter().map(|(fw, _)| fw).collect()
    }
}

// ─── Conversation Memory ───────────────────────────────────────────────────

/// Structured event from an agent/user interaction, linked to the symbol graph.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ConversationEvent {
    pub id: u64,
    pub timestamp_ms: u64,
    pub kind: EventKind,
    /// Symbol hashes this event relates to (links into the graph)
    pub symbols: Vec<u64>,
    /// Compact summary (one sentence)
    pub summary: String,
    /// Optional tags for filtering
    pub tags: Vec<String>,
    /// Session ID for grouping events within a conversation
    pub session_id: String,
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
pub enum EventKind {
    Decision,
    Deadend,
    Preference,
    CodeChange,
    Error,
    Insight,
    Question,
    ToolCall,
}

/// Conversation memory: tracks agent interactions as structured events linked to
/// the symbol graph. Unlike mem0's text-blob-in-vector-DB approach, events are
/// graph-aware — recall follows edges instead of scanning all memories.
#[derive(Debug, Clone, Serialize, Deserialize, Default)]
pub struct ConversationMemory {
    pub events: Vec<ConversationEvent>,
    /// Counter for generating unique event IDs
    next_id: u64,
    pub version: u32,
}

const CONVERSATION_MEMORY_FILE: &str = ".wrkr/conversations.json";

pub fn conversation_memory_path(project_root: &Path) -> PathBuf {
    project_root.join(CONVERSATION_MEMORY_FILE)
}

pub fn load_conversation_memory(project_root: &Path) -> ConversationMemory {
    let path = conversation_memory_path(project_root);
    match std::fs::read_to_string(&path) {
        Ok(content) => serde_json::from_str(&content).unwrap_or_default(),
        Err(_) => ConversationMemory::default(),
    }
}

pub fn save_conversation_memory(
    project_root: &Path,
    memory: &ConversationMemory,
) -> std::io::Result<()> {
    let path = conversation_memory_path(project_root);
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent)?;
    }
    let json = serde_json::to_string_pretty(memory)
        .map_err(|e| std::io::Error::new(std::io::ErrorKind::Other, e))?;
    std::fs::write(&path, json)
}

impl ConversationMemory {
    /// Store a new event. Returns the assigned ID.
    pub fn remember(
        &mut self,
        kind: EventKind,
        summary: &str,
        symbols: Vec<u64>,
        tags: Vec<String>,
        session_id: &str,
    ) -> u64 {
        let id = self.next_id;
        self.next_id += 1;
        self.events.push(ConversationEvent {
            id,
            timestamp_ms: now_ms(),
            kind,
            symbols,
            summary: summary.to_string(),
            tags,
            session_id: session_id.to_string(),
        });
        self.version += 1;
        id
    }

    /// Graph-aware recall: given a set of symbol hashes the agent is currently
    /// working with, find all events that relate to those symbols or their
    /// neighbors. This is O(events * symbols) but both are small in practice.
    pub fn recall_by_symbols(&self, symbol_hashes: &[u64], limit: usize) -> Vec<&ConversationEvent> {
        let hash_set: std::collections::HashSet<u64> = symbol_hashes.iter().copied().collect();
        let mut hits: Vec<&ConversationEvent> = self.events.iter()
            .filter(|e| e.symbols.iter().any(|h| hash_set.contains(h)))
            .collect();
        hits.sort_by(|a, b| b.timestamp_ms.cmp(&a.timestamp_ms));
        hits.truncate(limit);
        hits
    }

    /// Text-based recall with word-level matching and relevance scoring.
    ///
    /// Tokenizes the query into words and scores each event by:
    ///   - exact word matches in summary (2 pts each)
    ///   - exact word matches in tags (3 pts each, tags are high-signal)
    ///   - substring match in summary (0.5 pts, lower confidence)
    ///   - recency bias (score * 1.1 for events within last hour)
    ///
    /// Only events with score > 0 are returned, sorted by score descending.
    pub fn recall_by_text(&self, query: &str, limit: usize) -> Vec<&ConversationEvent> {
        let q_lower = query.to_lowercase();
        let query_words: Vec<&str> = q_lower.split_whitespace()
            .filter(|w| w.len() >= 2)
            .collect();

        if query_words.is_empty() {
            return Vec::new();
        }

        let now = now_ms();
        let one_hour_ms = 3_600_000u64;

        let mut scored: Vec<(&ConversationEvent, f32)> = self.events.iter()
            .filter_map(|e| {
                let summary_lower = e.summary.to_lowercase();
                let summary_words: Vec<&str> = summary_lower.split_whitespace().collect();
                let mut score: f32 = 0.0;

                for qw in &query_words {
                    if summary_words.iter().any(|sw| sw == qw) {
                        score += 2.0;
                    } else if summary_lower.contains(qw) {
                        score += 0.5;
                    }

                    for tag in &e.tags {
                        let tag_lower = tag.to_lowercase();
                        if tag_lower == *qw || tag_lower.split_whitespace().any(|tw| tw == *qw) {
                            score += 3.0;
                        }
                    }
                }

                if score <= 0.0 { return None; }

                if now.saturating_sub(e.timestamp_ms) < one_hour_ms {
                    score *= 1.1;
                }

                Some((e, score))
            })
            .collect();

        scored.sort_by(|a, b| {
            b.1.partial_cmp(&a.1)
                .unwrap_or(std::cmp::Ordering::Equal)
                .then_with(|| b.0.timestamp_ms.cmp(&a.0.timestamp_ms))
        });
        scored.truncate(limit);
        scored.into_iter().map(|(e, _)| e).collect()
    }

    /// Recall by kind (e.g., all deadends, all decisions).
    pub fn recall_by_kind(&self, kind: EventKind, limit: usize) -> Vec<&ConversationEvent> {
        let mut hits: Vec<&ConversationEvent> = self.events.iter()
            .filter(|e| e.kind == kind)
            .collect();
        hits.sort_by(|a, b| b.timestamp_ms.cmp(&a.timestamp_ms));
        hits.truncate(limit);
        hits
    }

    /// Recall by session, limited to the most recent `limit` events.
    pub fn recall_by_session(&self, session_id: &str, limit: usize) -> Vec<&ConversationEvent> {
        let mut hits: Vec<&ConversationEvent> = self.events.iter()
            .filter(|e| e.session_id == session_id)
            .collect();
        hits.sort_by(|a, b| b.timestamp_ms.cmp(&a.timestamp_ms));
        hits.truncate(limit);
        hits
    }

    /// Delete a memory by ID. Returns true if found and removed.
    pub fn forget(&mut self, id: u64) -> bool {
        let before = self.events.len();
        self.events.retain(|e| e.id != id);
        let removed = self.events.len() < before;
        if removed {
            self.version += 1;
        }
        removed
    }

    /// Delete all events older than `max_age_ms`.
    pub fn gc(&mut self, max_age_ms: u64) -> usize {
        let cutoff = now_ms().saturating_sub(max_age_ms);
        let before = self.events.len();
        self.events.retain(|e| e.timestamp_ms >= cutoff);
        let removed = before - self.events.len();
        if removed > 0 {
            self.version += 1;
        }
        removed
    }

    /// Generate a compact session summary: counts by kind + key decisions.
    pub fn session_summary(&self, session_id: &str) -> String {
        let events = self.recall_by_session(session_id, usize::MAX);
        if events.is_empty() {
            return "No events recorded for this session.".to_string();
        }

        let mut counts: HashMap<&str, usize> = HashMap::new();
        let mut decisions = Vec::new();
        let mut deadends = Vec::new();

        for e in &events {
            let kind_str = match e.kind {
                EventKind::Decision => "decisions",
                EventKind::Deadend => "deadends",
                EventKind::Preference => "preferences",
                EventKind::CodeChange => "code_changes",
                EventKind::Error => "errors",
                EventKind::Insight => "insights",
                EventKind::Question => "questions",
                EventKind::ToolCall => "tool_calls",
            };
            *counts.entry(kind_str).or_default() += 1;

            match e.kind {
                EventKind::Decision => decisions.push(e.summary.as_str()),
                EventKind::Deadend => deadends.push(e.summary.as_str()),
                _ => {}
            }
        }

        let mut parts = vec![format!("Session {} ({} events):", session_id, events.len())];
        for (kind, count) in &counts {
            parts.push(format!("  {}: {}", kind, count));
        }
        if !decisions.is_empty() {
            parts.push("Key decisions:".to_string());
            for d in decisions.iter().rev().take(5) {
                parts.push(format!("  - {}", d));
            }
        }
        if !deadends.is_empty() {
            parts.push("Dead ends (avoid repeating):".to_string());
            for d in deadends.iter().rev().take(3) {
                parts.push(format!("  - {}", d));
            }
        }
        parts.join("\n")
    }

    pub fn total_events(&self) -> usize {
        self.events.len()
    }

    /// Archive a session: generate a compressed summary event and optionally
    /// prune the individual events for that session to save space.
    pub fn archive_session(&mut self, session_id: &str) -> Option<u64> {
        let summary = self.session_summary(session_id);
        if summary.starts_with("No events") {
            return None;
        }

        let session_events = self.recall_by_session(session_id, usize::MAX);
        let symbol_hashes: Vec<u64> = session_events.iter()
            .flat_map(|e| e.symbols.iter().copied())
            .collect::<std::collections::HashSet<u64>>()
            .into_iter()
            .collect();

        let id = self.remember(
            EventKind::Insight,
            &format!("[SESSION_ARCHIVE] {}", summary),
            symbol_hashes,
            vec!["session_archive".to_string(), session_id.to_string()],
            "archive",
        );

        // Remove individual events for this session (keep the archive)
        self.events.retain(|e| {
            e.session_id != session_id || e.tags.contains(&"session_archive".to_string())
        });

        Some(id)
    }

    /// Cross-session recall: find events from past sessions that relate to
    /// current symbols. Returns the most relevant archived session summaries.
    pub fn recall_cross_session(
        &self,
        current_symbols: &[u64],
        exclude_session: &str,
        limit: usize,
    ) -> Vec<&ConversationEvent> {
        let hash_set: std::collections::HashSet<u64> = current_symbols.iter().copied().collect();
        let mut hits: Vec<&ConversationEvent> = self.events.iter()
            .filter(|e| {
                e.session_id != exclude_session
                    && e.symbols.iter().any(|h| hash_set.contains(h))
            })
            .collect();
        hits.sort_by(|a, b| b.timestamp_ms.cmp(&a.timestamp_ms));
        hits.truncate(limit);
        hits
    }
}

// ─── Cross-project learning & aggregation ──────────────────────────────────

/// Organization-level shared memory (stored at a shared path or synced via cloud).
#[derive(Debug, Clone, Serialize, Deserialize, Default)]
pub struct OrgMemory {
    /// Rules that the org has globally suppressed
    pub suppressions: Vec<Suppression>,
    /// FP patterns aggregated across all org projects
    pub false_positive_patterns: Vec<FalsePositivePattern>,
    /// Common observations seen across multiple projects
    pub observations: Vec<Observation>,
    /// Shared taint model entries learned from the org's codebases
    pub shared_models: Vec<SharedModelEntry>,
    pub version: u32,
}

/// A taint model entry shared across the org.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SharedModelEntry {
    pub role: String,
    pub pattern: String,
    pub cwes: Vec<u32>,
    pub contributed_by: String,
    pub confidence: f32,
    pub observations: u32,
}

pub fn org_memory_path() -> PathBuf {
    user_memory_dir().join("org-memory.json")
}

pub fn load_org_memory() -> OrgMemory {
    let path = org_memory_path();
    match std::fs::read_to_string(&path) {
        Ok(content) => serde_json::from_str(&content).unwrap_or_default(),
        Err(_) => OrgMemory::default(),
    }
}

pub fn save_org_memory(memory: &OrgMemory) -> std::io::Result<()> {
    let dir = user_memory_dir();
    std::fs::create_dir_all(&dir)?;
    let path = dir.join("org-memory.json");
    let json = serde_json::to_string_pretty(memory)
        .map_err(|e| std::io::Error::new(std::io::ErrorKind::Other, e))?;
    std::fs::write(&path, json)
}

/// Aggregate repo memory into user memory (called after analysis).
pub fn aggregate_to_user(repo: &RepoMemory, project_path: &str) -> UserMemory {
    let mut user = load_user_memory();

    let stats = ProjectStats {
        path: project_path.to_string(),
        last_analyzed_ms: now_ms(),
        total_findings: repo.actions.len() as u32,
        findings_fixed: repo.actions.iter()
            .filter(|a| matches!(a.action, Action::Fixed))
            .count() as u32,
        findings_suppressed: repo.actions.iter()
            .filter(|a| matches!(a.action, Action::Suppressed))
            .count() as u32,
        frameworks_detected: repo.observations.iter()
            .filter(|o| o.key.starts_with("framework_"))
            .map(|o| o.value.clone())
            .collect(),
    };

    user.update_project_stats(project_path, stats);

    // Promote high-confidence FP patterns to user level
    for fp in &repo.false_positive_patterns {
        if fp.confidence > 0.8 && fp.dismiss_count >= 3 {
            let exists = user.suppressions.iter().any(|s| s.rule_id == fp.rule_id);
            if !exists {
                user.observations.push(Observation {
                    key: format!("auto_fp_{}", fp.rule_id),
                    value: format!("FP pattern from {}", project_path),
                    confidence: fp.confidence,
                    observations_count: fp.dismiss_count,
                });
            }
        }
    }

    let _ = save_user_memory(&user);
    user
}

/// Aggregate user memory into org memory.
pub fn aggregate_to_org(user: &UserMemory) -> OrgMemory {
    let mut org = load_org_memory();

    for obs in &user.observations {
        let existing = org.observations.iter_mut().find(|o| o.key == obs.key);
        if let Some(o) = existing {
            o.observations_count += obs.observations_count;
            o.confidence = (o.observations_count as f32 / (o.observations_count as f32 + 5.0)).min(0.99);
        } else {
            org.observations.push(obs.clone());
        }
    }

    org.version += 1;
    let _ = save_org_memory(&org);
    org
}

fn now_ms() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as u64
}

// ─── Tests ─────────────────────────────────────────────────────────────────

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
    fn repo_memory_suppression() {
        let mut mem = RepoMemory::default();
        mem.add_suppression(Suppression {
            rule_id: "DIM289".to_string(),
            file_pattern: Some("app/routes/admin.py".to_string()),
            line: Some(42),
            reason: "false positive: parameterized query".to_string(),
            scope: SuppressionScope::Line,
            created_ms: now_ms(),
        });

        assert!(mem.is_suppressed("DIM289", "app/routes/admin.py", 42));
        assert!(!mem.is_suppressed("DIM289", "app/routes/admin.py", 43));
        assert!(!mem.is_suppressed("DIM290", "app/routes/admin.py", 42));
    }

    #[test]
    fn repo_memory_fp_pattern_learning() {
        let mut mem = RepoMemory::default();

        for _ in 0..5 {
            mem.record_action(FindingAction {
                rule_id: "DIM289".to_string(),
                file: "crud.py".to_string(),
                line: 10,
                action: Action::Dismissed,
                timestamp_ms: now_ms(),
            });
        }

        let fp = mem.false_positive_patterns.iter()
            .find(|p| p.rule_id == "DIM289")
            .expect("should have learned FP pattern");
        assert_eq!(fp.dismiss_count, 5);
        assert!(fp.confidence > 0.6, "confidence should increase: {}", fp.confidence);
    }

    #[test]
    fn repo_memory_observations() {
        let mut mem = RepoMemory::default();
        mem.observe("primary_framework", "fastapi");
        mem.observe("primary_framework", "fastapi");
        mem.observe("primary_framework", "fastapi");

        let obs = mem.observations.iter().find(|o| o.key == "primary_framework").unwrap();
        assert_eq!(obs.observations_count, 3);
        assert!(obs.confidence > 0.4);
    }

    #[test]
    fn user_memory_common_frameworks() {
        let mut mem = UserMemory::default();
        mem.update_project_stats("/project/a", ProjectStats {
            path: "/project/a".to_string(),
            frameworks_detected: vec!["fastapi".to_string(), "sqlalchemy".to_string()],
            ..Default::default()
        });
        mem.update_project_stats("/project/b", ProjectStats {
            path: "/project/b".to_string(),
            frameworks_detected: vec!["fastapi".to_string(), "celery".to_string()],
            ..Default::default()
        });

        let common = mem.common_frameworks();
        assert_eq!(common[0], "fastapi");
    }

    #[test]
    fn serialization_roundtrip() {
        let mut mem = RepoMemory::default();
        mem.observe("test", "value");
        mem.add_suppression(Suppression {
            rule_id: "DIM100".to_string(),
            file_pattern: None,
            line: None,
            reason: "test".to_string(),
            scope: SuppressionScope::Project,
            created_ms: 0,
        });

        let json = serde_json::to_string(&mem).unwrap();
        let loaded: RepoMemory = serde_json::from_str(&json).unwrap();
        assert_eq!(loaded.suppressions.len(), 1);
        assert_eq!(loaded.observations.len(), 1);
    }
}
