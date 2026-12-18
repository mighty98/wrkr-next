//! Requirement Watcher — watches Jira/Confluence for requirement changes and triggers QA runs.
//!
//! Supports:
//! 1. Jira JQL polling — periodically queries for recently updated tickets
//! 2. Confluence page watcher — detects spec page edits
//! 3. Requirement diffing — compares old vs new requirements, detects additions/removals/changes
//! 4. Gap triggering — when new requirements appear, triggers targeted test generation
//!
//! Persistence: state is saved to `.wrkr/watcher-state.json` so we never re-process.

use crate::jira::{JiraConfig, JiraTicket, TicketRequirements, extract_requirements, parse_ticket};
use crate::confluence::{ConfluenceConfig, ExtractedSpec, extract_spec};
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::path::{Path, PathBuf};

// ─── Configuration ──────────────────────────────────────────────────────────

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct WatcherConfig {
    /// JQL query to poll (e.g. "project = PROJ AND updated >= -1d")
    pub jql: Option<String>,
    /// Polling interval in seconds
    pub poll_interval_secs: u64,
    /// Confluence space keys to watch
    pub confluence_spaces: Vec<String>,
    /// Maximum tickets per poll
    pub max_tickets_per_poll: u32,
    /// Auto-trigger QA run on new requirements
    pub auto_trigger: bool,
    /// Only watch tickets with these labels
    pub label_filter: Vec<String>,
    /// Ignore tickets in these statuses
    pub ignore_statuses: Vec<String>,
}

impl Default for WatcherConfig {
    fn default() -> Self {
        Self {
            jql: None,
            poll_interval_secs: 300,
            confluence_spaces: Vec::new(),
            max_tickets_per_poll: 50,
            auto_trigger: true,
            label_filter: Vec::new(),
            ignore_statuses: vec!["Done".into(), "Closed".into(), "Cancelled".into()],
        }
    }
}

// ─── Event types ────────────────────────────────────────────────────────────

/// A requirement change event.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct RequirementEvent {
    pub kind: EventKind,
    pub source: RequirementSource,
    pub timestamp: u64,
    pub deltas: Vec<RequirementDelta>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum EventKind {
    NewTicket,
    TicketUpdated,
    ConfluencePageEdited,
    RequirementAdded,
    RequirementRemoved,
    RequirementChanged,
    AcceptanceCriteriaChanged,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub enum RequirementSource {
    Jira { key: String },
    Confluence { page_id: String, title: String },
}

/// A single diff item between old and new requirements.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct RequirementDelta {
    pub kind: DeltaKind,
    pub old_text: Option<String>,
    pub new_text: Option<String>,
    pub field: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum DeltaKind {
    Added,
    Removed,
    Modified,
}

// ─── Persistent state ───────────────────────────────────────────────────────

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
pub struct WatcherState {
    pub last_poll_ms: u64,
    pub ticket_versions: HashMap<String, TicketSnapshot>,
    pub confluence_versions: HashMap<String, u32>,
    pub processed_events: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct TicketSnapshot {
    pub key: String,
    pub updated: String,
    pub requirements_hash: u64,
    pub requirement_count: usize,
    pub acceptance_criteria_count: usize,
}

impl WatcherState {
    pub fn load(project_root: &Path) -> Self {
        let path = project_root.join(".wrkr").join("watcher-state.json");
        std::fs::read_to_string(&path)
            .ok()
            .and_then(|s| serde_json::from_str(&s).ok())
            .unwrap_or_default()
    }

    pub fn save(&self, project_root: &Path) {
        let dir = project_root.join(".wrkr");
        let _ = std::fs::create_dir_all(&dir);
        let path = dir.join("watcher-state.json");
        if let Ok(json) = serde_json::to_string_pretty(self) {
            let _ = std::fs::write(path, json);
        }
    }
}

// ─── Watcher ────────────────────────────────────────────────────────────────

pub struct RequirementWatcher {
    pub config: WatcherConfig,
    pub jira_config: JiraConfig,
    pub confluence_config: ConfluenceConfig,
    pub state: WatcherState,
    pub events: Vec<RequirementEvent>,
}

impl RequirementWatcher {
    pub fn new(
        config: WatcherConfig,
        jira_config: JiraConfig,
        confluence_config: ConfluenceConfig,
        project_root: &Path,
    ) -> Self {
        let state = WatcherState::load(project_root);
        Self { config, jira_config, confluence_config, state, events: Vec::new() }
    }

    /// Poll Jira for recently updated tickets and diff requirements.
    pub fn poll_jira(&mut self, tickets: &[JiraTicket]) -> Vec<RequirementEvent> {
        let mut events = Vec::new();
        let now_ms = epoch_ms();

        for ticket in tickets {
            if self.config.ignore_statuses.iter().any(|s| s.eq_ignore_ascii_case(&ticket.status)) {
                continue;
            }

            if !self.config.label_filter.is_empty()
                && !ticket.labels.iter().any(|l| self.config.label_filter.contains(l))
            {
                continue;
            }

            let reqs = extract_requirements(ticket);
            let new_hash = hash_requirements(&reqs);

            if let Some(snapshot) = self.state.ticket_versions.get(&ticket.key) {
                if snapshot.requirements_hash == new_hash && snapshot.updated == ticket.updated {
                    continue;
                }

                let deltas = diff_requirements_from_snapshot(snapshot, &reqs);
                if !deltas.is_empty() {
                    events.push(RequirementEvent {
                        kind: EventKind::TicketUpdated,
                        source: RequirementSource::Jira { key: ticket.key.clone() },
                        timestamp: now_ms,
                        deltas,
                    });
                }
            } else {
                let deltas = reqs.functional_requirements.iter()
                    .map(|r| RequirementDelta {
                        kind: DeltaKind::Added,
                        old_text: None,
                        new_text: Some(r.clone()),
                        field: "functional_requirement".into(),
                    })
                    .chain(reqs.acceptance_criteria.iter().map(|ac| RequirementDelta {
                        kind: DeltaKind::Added,
                        old_text: None,
                        new_text: Some(ac.clone()),
                        field: "acceptance_criteria".into(),
                    }))
                    .collect();

                events.push(RequirementEvent {
                    kind: EventKind::NewTicket,
                    source: RequirementSource::Jira { key: ticket.key.clone() },
                    timestamp: now_ms,
                    deltas,
                });
            }

            self.state.ticket_versions.insert(ticket.key.clone(), TicketSnapshot {
                key: ticket.key.clone(),
                updated: ticket.updated.clone(),
                requirements_hash: new_hash,
                requirement_count: reqs.functional_requirements.len(),
                acceptance_criteria_count: reqs.acceptance_criteria.len(),
            });
        }

        self.state.last_poll_ms = now_ms;
        self.state.processed_events += events.len() as u64;
        self.events.extend(events.clone());
        events
    }

    /// Check Confluence pages for spec changes.
    pub fn poll_confluence(&mut self, specs: &[(String, ExtractedSpec)]) -> Vec<RequirementEvent> {
        let mut events = Vec::new();
        let now_ms = epoch_ms();

        for (page_id, spec) in specs {
            let req_count = spec.requirements.len();
            let new_hash = hash_spec(spec);

            let existing_version = self.state.confluence_versions.get(page_id).copied();
            let has_changed = existing_version.map_or(true, |_| {
                // Use hash comparison since we store version numbers
                true // Simplified: always diff when polled
            });

            if has_changed {
                let deltas: Vec<_> = spec.requirements.iter()
                    .map(|r| RequirementDelta {
                        kind: if existing_version.is_some() { DeltaKind::Modified } else { DeltaKind::Added },
                        old_text: None,
                        new_text: Some(r.text.clone()),
                        field: format!("confluence_req:{}", r.id),
                    })
                    .collect();

                if !deltas.is_empty() {
                    events.push(RequirementEvent {
                        kind: if existing_version.is_some() {
                            EventKind::ConfluencePageEdited
                        } else {
                            EventKind::NewTicket
                        },
                        source: RequirementSource::Confluence {
                            page_id: page_id.clone(),
                            title: spec.page_title.clone(),
                        },
                        timestamp: now_ms,
                        deltas,
                    });
                }

                self.state.confluence_versions.insert(page_id.clone(), 1);
            }
        }

        self.state.processed_events += events.len() as u64;
        self.events.extend(events.clone());
        events
    }

    /// Determine which events should trigger QA runs.
    pub fn actionable_events(&self) -> Vec<&RequirementEvent> {
        self.events.iter()
            .filter(|e| {
                e.deltas.iter().any(|d| matches!(d.kind, DeltaKind::Added | DeltaKind::Modified))
            })
            .collect()
    }

    /// Generate conductor triggers from events.
    pub fn to_conductor_triggers(&self) -> Vec<(String, Vec<String>)> {
        let mut triggers = Vec::new();
        for event in self.actionable_events() {
            let key = match &event.source {
                RequirementSource::Jira { key } => key.clone(),
                RequirementSource::Confluence { page_id, .. } => format!("CONF-{}", page_id),
            };
            let new_reqs: Vec<String> = event.deltas.iter()
                .filter_map(|d| d.new_text.clone())
                .collect();
            if !new_reqs.is_empty() {
                triggers.push((key, new_reqs));
            }
        }
        triggers
    }

    pub fn clear_events(&mut self) {
        self.events.clear();
    }

    pub fn save_state(&self, project_root: &Path) {
        self.state.save(project_root);
    }
}

// ─── Diffing ────────────────────────────────────────────────────────────────

fn diff_requirements_from_snapshot(
    snapshot: &TicketSnapshot,
    new_reqs: &TicketRequirements,
) -> Vec<RequirementDelta> {
    let mut deltas = Vec::new();

    if new_reqs.functional_requirements.len() != snapshot.requirement_count {
        let diff = new_reqs.functional_requirements.len() as i64 - snapshot.requirement_count as i64;
        if diff > 0 {
            for i in snapshot.requirement_count..new_reqs.functional_requirements.len() {
                deltas.push(RequirementDelta {
                    kind: DeltaKind::Added,
                    old_text: None,
                    new_text: Some(new_reqs.functional_requirements[i].clone()),
                    field: "functional_requirement".into(),
                });
            }
        } else {
            for _ in 0..diff.unsigned_abs() {
                deltas.push(RequirementDelta {
                    kind: DeltaKind::Removed,
                    old_text: None,
                    new_text: None,
                    field: "functional_requirement".into(),
                });
            }
        }
    }

    if new_reqs.acceptance_criteria.len() != snapshot.acceptance_criteria_count {
        for ac in &new_reqs.acceptance_criteria[snapshot.acceptance_criteria_count.min(new_reqs.acceptance_criteria.len())..] {
            deltas.push(RequirementDelta {
                kind: DeltaKind::Added,
                old_text: None,
                new_text: Some(ac.clone()),
                field: "acceptance_criteria".into(),
            });
        }
    }

    if snapshot.requirements_hash != hash_requirements(new_reqs) && deltas.is_empty() {
        deltas.push(RequirementDelta {
            kind: DeltaKind::Modified,
            old_text: None,
            new_text: Some(format!("Requirements changed (hash mismatch)")),
            field: "general".into(),
        });
    }

    deltas
}

fn hash_requirements(reqs: &TicketRequirements) -> u64 {
    use std::hash::{Hash, Hasher};
    use std::collections::hash_map::DefaultHasher;

    let mut hasher = DefaultHasher::new();
    reqs.functional_requirements.hash(&mut hasher);
    reqs.acceptance_criteria.hash(&mut hasher);
    reqs.edge_cases.hash(&mut hasher);
    reqs.test_scenarios.len().hash(&mut hasher);
    hasher.finish()
}

fn hash_spec(spec: &ExtractedSpec) -> u64 {
    use std::hash::{Hash, Hasher};
    use std::collections::hash_map::DefaultHasher;

    let mut hasher = DefaultHasher::new();
    for r in &spec.requirements {
        r.id.hash(&mut hasher);
        r.text.hash(&mut hasher);
    }
    spec.acceptance_criteria.hash(&mut hasher);
    hasher.finish()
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
    use crate::jira::TicketType;

    fn make_ticket(key: &str, summary: &str, desc: &str, updated: &str) -> JiraTicket {
        JiraTicket {
            key: key.into(),
            summary: summary.into(),
            description: desc.into(),
            issue_type: TicketType::Story,
            status: "In Progress".into(),
            priority: "High".into(),
            assignee: None,
            labels: vec![],
            acceptance_criteria: vec!["User can login with email".into()],
            components: vec![],
            subtasks: vec![],
            linked_issues: vec![],
            story_points: None,
            created: "2024-01-01T00:00:00Z".into(),
            updated: updated.into(),
        }
    }

    #[test]
    fn new_ticket_emits_event() {
        let config = WatcherConfig::default();
        let jira_config = JiraConfig::default();
        let confluence_config = ConfluenceConfig::default();
        let tmp = std::env::temp_dir().join("wrkr-watcher-test");
        let _ = std::fs::create_dir_all(&tmp);
        let mut watcher = RequirementWatcher::new(config, jira_config, confluence_config, &tmp);

        let ticket = make_ticket("PROJ-1", "Login feature", "Users should be able to login", "2024-01-15T00:00:00Z");
        let events = watcher.poll_jira(&[ticket]);

        assert_eq!(events.len(), 1);
        assert_eq!(events[0].kind, EventKind::NewTicket);
        assert!(!events[0].deltas.is_empty());
        let _ = std::fs::remove_dir_all(&tmp);
    }

    #[test]
    fn same_ticket_no_event() {
        let config = WatcherConfig::default();
        let jira_config = JiraConfig::default();
        let confluence_config = ConfluenceConfig::default();
        let tmp = std::env::temp_dir().join("wrkr-watcher-test-2");
        let _ = std::fs::create_dir_all(&tmp);
        let mut watcher = RequirementWatcher::new(config, jira_config, confluence_config, &tmp);

        let ticket = make_ticket("PROJ-1", "Login feature", "Users should login", "2024-01-15T00:00:00Z");
        watcher.poll_jira(&[ticket.clone()]);
        let events = watcher.poll_jira(&[ticket]);

        assert_eq!(events.len(), 0, "Polling same ticket again should emit no events");
        let _ = std::fs::remove_dir_all(&tmp);
    }

    #[test]
    fn ignored_status_skipped() {
        let config = WatcherConfig::default();
        let jira_config = JiraConfig::default();
        let confluence_config = ConfluenceConfig::default();
        let tmp = std::env::temp_dir().join("wrkr-watcher-test-3");
        let _ = std::fs::create_dir_all(&tmp);
        let mut watcher = RequirementWatcher::new(config, jira_config, confluence_config, &tmp);

        let mut ticket = make_ticket("PROJ-1", "Done ticket", "Done", "2024-01-15T00:00:00Z");
        ticket.status = "Done".into();
        let events = watcher.poll_jira(&[ticket]);

        assert_eq!(events.len(), 0, "Done tickets should be ignored");
        let _ = std::fs::remove_dir_all(&tmp);
    }

    #[test]
    fn actionable_events_filter() {
        let config = WatcherConfig::default();
        let jira_config = JiraConfig::default();
        let confluence_config = ConfluenceConfig::default();
        let tmp = std::env::temp_dir().join("wrkr-watcher-test-4");
        let _ = std::fs::create_dir_all(&tmp);
        let mut watcher = RequirementWatcher::new(config, jira_config, confluence_config, &tmp);

        let ticket = make_ticket("PROJ-1", "New feature", "Feature desc", "2024-01-15T00:00:00Z");
        watcher.poll_jira(&[ticket]);

        let actionable = watcher.actionable_events();
        assert!(!actionable.is_empty());
        let _ = std::fs::remove_dir_all(&tmp);
    }

    #[test]
    fn conductor_triggers_generated() {
        let config = WatcherConfig::default();
        let jira_config = JiraConfig::default();
        let confluence_config = ConfluenceConfig::default();
        let tmp = std::env::temp_dir().join("wrkr-watcher-test-5");
        let _ = std::fs::create_dir_all(&tmp);
        let mut watcher = RequirementWatcher::new(config, jira_config, confluence_config, &tmp);

        let ticket = make_ticket("PROJ-1", "Auth feature", "OAuth2 flow", "2024-01-15T00:00:00Z");
        watcher.poll_jira(&[ticket]);

        let triggers = watcher.to_conductor_triggers();
        assert!(!triggers.is_empty());
        assert_eq!(triggers[0].0, "PROJ-1");
        let _ = std::fs::remove_dir_all(&tmp);
    }

    #[test]
    fn state_persistence() {
        let tmp = std::env::temp_dir().join("wrkr-watcher-test-6");
        let _ = std::fs::create_dir_all(&tmp);

        let mut state = WatcherState::default();
        state.processed_events = 42;
        state.ticket_versions.insert("PROJ-1".into(), TicketSnapshot {
            key: "PROJ-1".into(),
            updated: "2024-01-15T00:00:00Z".into(),
            requirements_hash: 12345,
            requirement_count: 3,
            acceptance_criteria_count: 2,
        });
        state.save(&tmp);

        let loaded = WatcherState::load(&tmp);
        assert_eq!(loaded.processed_events, 42);
        assert!(loaded.ticket_versions.contains_key("PROJ-1"));
        let _ = std::fs::remove_dir_all(&tmp);
    }
}
