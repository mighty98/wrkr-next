//! Unified Event Bus — every action in wrkr emits an event that flows to
//! learning, trends, notifications, and audit.
//!
//! Architecture:
//! - Events are typed enums with timestamps and metadata
//! - Subscribers register handlers for event types
//! - Events are dispatched synchronously within the same process
//! - Events are persisted to SQLite for audit trail
//! - The bus integrates with: learning system, trend engine, notifications, HITL

use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};

// ─── Event types ────────────────────────────────────────────────────────────

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Event {
    pub id: String,
    pub kind: EventKind,
    pub timestamp_ms: u64,
    pub source: EventSource,
    pub data: EventData,
    pub metadata: HashMap<String, String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
pub enum EventKind {
    // Analysis events
    StaticAnalysisComplete,
    DataflowAnalysisComplete,
    ContractInferred,
    ContractViolated,
    SecurityFindingDetected,

    // Test events
    TestGenerated,
    TestExecuted,
    TestPassed,
    TestFailed,
    TestFlaky,
    CoverageCollected,

    // QA conductor events
    QaRunStarted,
    QaRunCompleted,
    IterationCompleted,
    FindingReported,
    VerdictReached,

    // Requirement events
    RequirementDetected,
    RequirementChanged,
    RequirementTraced,
    RequirementGap,

    // HITL events
    ProposalCreated,
    ProposalApproved,
    ProposalRejected,
    FpDismissed,

    // Learning events
    PatternLearned,
    WeightAdjusted,
    ConfidenceUpdated,
    TrendDetected,
    AnomalyDetected,

    // Code review events
    ReviewCompleted,
    SuggestionAccepted,
    SuggestionRejected,

    // Mutation events
    MutantGenerated,
    MutantKilled,
    MutantSurvived,

    // System events
    ConfigChanged,
    IndexComplete,
    Error,
}

impl EventKind {
    pub fn category(&self) -> &'static str {
        match self {
            EventKind::StaticAnalysisComplete | EventKind::DataflowAnalysisComplete
            | EventKind::ContractInferred | EventKind::ContractViolated
            | EventKind::SecurityFindingDetected => "analysis",

            EventKind::TestGenerated | EventKind::TestExecuted
            | EventKind::TestPassed | EventKind::TestFailed
            | EventKind::TestFlaky | EventKind::CoverageCollected => "test",

            EventKind::QaRunStarted | EventKind::QaRunCompleted
            | EventKind::IterationCompleted | EventKind::FindingReported
            | EventKind::VerdictReached => "qa",

            EventKind::RequirementDetected | EventKind::RequirementChanged
            | EventKind::RequirementTraced | EventKind::RequirementGap => "requirement",

            EventKind::ProposalCreated | EventKind::ProposalApproved
            | EventKind::ProposalRejected | EventKind::FpDismissed => "hitl",

            EventKind::PatternLearned | EventKind::WeightAdjusted
            | EventKind::ConfidenceUpdated | EventKind::TrendDetected
            | EventKind::AnomalyDetected => "learning",

            EventKind::ReviewCompleted | EventKind::SuggestionAccepted
            | EventKind::SuggestionRejected => "review",

            EventKind::MutantGenerated | EventKind::MutantKilled
            | EventKind::MutantSurvived => "mutation",

            EventKind::ConfigChanged | EventKind::IndexComplete
            | EventKind::Error => "system",
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub enum EventSource {
    Conductor { run_id: String },
    StaticAnalysis,
    TestRunner,
    TestGen,
    LearningSystem,
    RequirementWatcher,
    CodeReview,
    MutationEngine,
    User,
    System,
}

/// Payload attached to an event. Kept as JSON-friendly key-value for flexibility.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct EventData {
    pub summary: String,
    pub fields: HashMap<String, serde_json::Value>,
}

impl EventData {
    pub fn new(summary: impl Into<String>) -> Self {
        Self { summary: summary.into(), fields: HashMap::new() }
    }

    pub fn with_field(mut self, key: impl Into<String>, value: impl Into<serde_json::Value>) -> Self {
        self.fields.insert(key.into(), value.into());
        self
    }
}

// ─── Event Bus ──────────────────────────────────────────────────────────────

pub type EventHandler = Box<dyn Fn(&Event) + Send + Sync>;

pub struct EventBus {
    handlers: HashMap<EventKind, Vec<Arc<EventHandler>>>,
    global_handlers: Vec<Arc<EventHandler>>,
    history: Mutex<Vec<Event>>,
    max_history: usize,
}

impl EventBus {
    pub fn new() -> Self {
        Self {
            handlers: HashMap::new(),
            global_handlers: Vec::new(),
            history: Mutex::new(Vec::new()),
            max_history: 10_000,
        }
    }

    /// Subscribe to a specific event kind.
    pub fn on(&mut self, kind: EventKind, handler: impl Fn(&Event) + Send + Sync + 'static) {
        self.handlers.entry(kind)
            .or_default()
            .push(Arc::new(Box::new(handler)));
    }

    /// Subscribe to ALL events.
    pub fn on_all(&mut self, handler: impl Fn(&Event) + Send + Sync + 'static) {
        self.global_handlers.push(Arc::new(Box::new(handler)));
    }

    /// Emit an event — dispatches to all matching handlers and stores in history.
    pub fn emit(&self, event: Event) {
        // Dispatch to specific handlers
        if let Some(handlers) = self.handlers.get(&event.kind) {
            for handler in handlers {
                handler(&event);
            }
        }

        // Dispatch to global handlers
        for handler in &self.global_handlers {
            handler(&event);
        }

        // Store in history
        if let Ok(mut history) = self.history.lock() {
            history.push(event);
            let len = history.len();
            if len > self.max_history {
                history.drain(0..len - self.max_history);
            }
        }
    }

    /// Query events by kind from history.
    pub fn query(&self, kind: EventKind) -> Vec<Event> {
        self.history.lock()
            .map(|h| h.iter().filter(|e| e.kind == kind).cloned().collect())
            .unwrap_or_default()
    }

    /// Query events by category from history.
    pub fn query_category(&self, category: &str) -> Vec<Event> {
        self.history.lock()
            .map(|h| h.iter().filter(|e| e.kind.category() == category).cloned().collect())
            .unwrap_or_default()
    }

    /// Get recent events (last N).
    pub fn recent(&self, n: usize) -> Vec<Event> {
        self.history.lock()
            .map(|h| h.iter().rev().take(n).cloned().collect())
            .unwrap_or_default()
    }

    /// Total event count.
    pub fn total_events(&self) -> usize {
        self.history.lock().map(|h| h.len()).unwrap_or(0)
    }

    /// Event counts by category.
    pub fn counts_by_category(&self) -> HashMap<String, usize> {
        let mut counts = HashMap::new();
        if let Ok(history) = self.history.lock() {
            for event in history.iter() {
                *counts.entry(event.kind.category().to_string()).or_insert(0) += 1;
            }
        }
        counts
    }

    /// Persist event history to JSON file.
    pub fn save_history(&self, project_root: &Path) {
        let dir = project_root.join(".wrkr");
        let _ = std::fs::create_dir_all(&dir);
        let path = dir.join("event-history.json");
        if let Ok(history) = self.history.lock() {
            if let Ok(json) = serde_json::to_string(&*history) {
                let _ = std::fs::write(path, json);
            }
        }
    }

    /// Load event history from JSON file.
    pub fn load_history(&self, project_root: &Path) {
        let path = project_root.join(".wrkr").join("event-history.json");
        if let Ok(json) = std::fs::read_to_string(&path) {
            if let Ok(events) = serde_json::from_str::<Vec<Event>>(&json) {
                if let Ok(mut history) = self.history.lock() {
                    *history = events;
                }
            }
        }
    }
}

impl Default for EventBus {
    fn default() -> Self {
        Self::new()
    }
}

// ─── Convenience constructors ───────────────────────────────────────────────

impl Event {
    pub fn new(kind: EventKind, source: EventSource, data: EventData) -> Self {
        Self {
            id: generate_event_id(),
            kind,
            timestamp_ms: epoch_ms(),
            source,
            data,
            metadata: HashMap::new(),
        }
    }

    pub fn with_meta(mut self, key: impl Into<String>, value: impl Into<String>) -> Self {
        self.metadata.insert(key.into(), value.into());
        self
    }

    pub fn qa_run_started(run_id: &str, trigger: &str) -> Self {
        Self::new(
            EventKind::QaRunStarted,
            EventSource::Conductor { run_id: run_id.into() },
            EventData::new(format!("QA run started: {}", trigger))
                .with_field("run_id", serde_json::Value::String(run_id.into()))
                .with_field("trigger", serde_json::Value::String(trigger.into())),
        )
    }

    pub fn qa_run_completed(run_id: &str, verdict: &str, score: f64) -> Self {
        Self::new(
            EventKind::QaRunCompleted,
            EventSource::Conductor { run_id: run_id.into() },
            EventData::new(format!("QA run completed: {} ({:.0}%)", verdict, score * 100.0))
                .with_field("run_id", serde_json::Value::String(run_id.into()))
                .with_field("verdict", serde_json::Value::String(verdict.into()))
                .with_field("score", serde_json::json!(score)),
        )
    }

    pub fn test_failed(test_name: &str, file: &str, error: &str) -> Self {
        Self::new(
            EventKind::TestFailed,
            EventSource::TestRunner,
            EventData::new(format!("Test failed: {}", test_name))
                .with_field("test_name", serde_json::Value::String(test_name.into()))
                .with_field("file", serde_json::Value::String(file.into()))
                .with_field("error", serde_json::Value::String(error.into())),
        )
    }

    pub fn finding_reported(kind: &str, severity: &str, file: &str, message: &str) -> Self {
        Self::new(
            EventKind::FindingReported,
            EventSource::StaticAnalysis,
            EventData::new(format!("[{}] {} in {}", severity, message, file))
                .with_field("kind", serde_json::Value::String(kind.into()))
                .with_field("severity", serde_json::Value::String(severity.into()))
                .with_field("file", serde_json::Value::String(file.into()))
                .with_field("message", serde_json::Value::String(message.into())),
        )
    }

    pub fn fp_dismissed(finding_id: &str, reason: &str) -> Self {
        Self::new(
            EventKind::FpDismissed,
            EventSource::User,
            EventData::new(format!("FP dismissed: {}", finding_id))
                .with_field("finding_id", serde_json::Value::String(finding_id.into()))
                .with_field("reason", serde_json::Value::String(reason.into())),
        )
    }

    pub fn pattern_learned(pattern: &str, confidence: f64) -> Self {
        Self::new(
            EventKind::PatternLearned,
            EventSource::LearningSystem,
            EventData::new(format!("Learned pattern: {}", pattern))
                .with_field("pattern", serde_json::Value::String(pattern.into()))
                .with_field("confidence", serde_json::json!(confidence)),
        )
    }

    pub fn anomaly_detected(metric: &str, expected: f64, actual: f64) -> Self {
        Self::new(
            EventKind::AnomalyDetected,
            EventSource::LearningSystem,
            EventData::new(format!("Anomaly in {}: expected {:.1}, got {:.1}", metric, expected, actual))
                .with_field("metric", serde_json::Value::String(metric.into()))
                .with_field("expected", serde_json::json!(expected))
                .with_field("actual", serde_json::json!(actual)),
        )
    }
}

fn generate_event_id() -> String {
    use std::sync::atomic::{AtomicU64, Ordering};
    static COUNTER: AtomicU64 = AtomicU64::new(0);
    let n = COUNTER.fetch_add(1, Ordering::Relaxed);
    let ts = epoch_ms();
    format!("evt-{}-{:06}", ts, n)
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
    use std::sync::atomic::{AtomicU32, Ordering};

    #[test]
    fn emit_and_query() {
        let bus = EventBus::new();

        bus.emit(Event::qa_run_started("run-1", "git-push"));
        bus.emit(Event::test_failed("test_login", "auth.rs", "assertion failed"));
        bus.emit(Event::qa_run_completed("run-1", "PASS", 0.92));

        assert_eq!(bus.total_events(), 3);
        assert_eq!(bus.query(EventKind::QaRunStarted).len(), 1);
        assert_eq!(bus.query(EventKind::TestFailed).len(), 1);
    }

    #[test]
    fn query_by_category() {
        let bus = EventBus::new();

        bus.emit(Event::qa_run_started("r1", "manual"));
        bus.emit(Event::finding_reported("logic", "high", "auth.rs", "null deref"));
        bus.emit(Event::test_failed("t1", "test.rs", "err"));

        let qa_events = bus.query_category("qa");
        assert_eq!(qa_events.len(), 2, "QA category should include run start and finding");
        assert_eq!(bus.query_category("test").len(), 1);
    }

    #[test]
    fn handler_invoked() {
        let mut bus = EventBus::new();
        let counter = Arc::new(AtomicU32::new(0));
        let counter_clone = counter.clone();

        bus.on(EventKind::TestFailed, move |_event| {
            counter_clone.fetch_add(1, Ordering::Relaxed);
        });

        bus.emit(Event::test_failed("t1", "a.rs", "err"));
        bus.emit(Event::test_failed("t2", "b.rs", "err"));
        bus.emit(Event::qa_run_started("r1", "manual"));

        assert_eq!(counter.load(Ordering::Relaxed), 2, "Handler should fire twice for 2 TestFailed events");
    }

    #[test]
    fn global_handler() {
        let mut bus = EventBus::new();
        let counter = Arc::new(AtomicU32::new(0));
        let counter_clone = counter.clone();

        bus.on_all(move |_event| {
            counter_clone.fetch_add(1, Ordering::Relaxed);
        });

        bus.emit(Event::qa_run_started("r1", "manual"));
        bus.emit(Event::test_failed("t1", "a.rs", "err"));
        bus.emit(Event::fp_dismissed("f1", "not a bug"));

        assert_eq!(counter.load(Ordering::Relaxed), 3, "Global handler should fire for all events");
    }

    #[test]
    fn recent_events() {
        let bus = EventBus::new();

        for i in 0..10 {
            bus.emit(Event::test_failed(&format!("t{}", i), "a.rs", "err"));
        }

        let recent = bus.recent(3);
        assert_eq!(recent.len(), 3);
    }

    #[test]
    fn counts_by_category() {
        let bus = EventBus::new();

        bus.emit(Event::qa_run_started("r1", "manual"));
        bus.emit(Event::qa_run_completed("r1", "PASS", 0.95));
        bus.emit(Event::test_failed("t1", "a.rs", "err"));
        bus.emit(Event::pattern_learned("fp_auth", 0.8));

        let counts = bus.counts_by_category();
        assert_eq!(*counts.get("qa").unwrap_or(&0), 2); // run_started + finding_reported
        assert_eq!(*counts.get("test").unwrap_or(&0), 1);
        assert_eq!(*counts.get("learning").unwrap_or(&0), 1);
    }

    #[test]
    fn event_data_builder() {
        let data = EventData::new("Test event")
            .with_field("count", serde_json::json!(42))
            .with_field("name", serde_json::Value::String("test".into()));

        assert_eq!(data.summary, "Test event");
        assert_eq!(data.fields.len(), 2);
    }

    #[test]
    fn event_categories_comprehensive() {
        assert_eq!(EventKind::StaticAnalysisComplete.category(), "analysis");
        assert_eq!(EventKind::TestFailed.category(), "test");
        assert_eq!(EventKind::QaRunStarted.category(), "qa");
        assert_eq!(EventKind::RequirementDetected.category(), "requirement");
        assert_eq!(EventKind::ProposalCreated.category(), "hitl");
        assert_eq!(EventKind::PatternLearned.category(), "learning");
        assert_eq!(EventKind::ReviewCompleted.category(), "review");
        assert_eq!(EventKind::MutantKilled.category(), "mutation");
        assert_eq!(EventKind::ConfigChanged.category(), "system");
    }

    #[test]
    fn persistence() {
        let tmp = std::env::temp_dir().join("wrkr-event-bus-test");
        let _ = std::fs::create_dir_all(&tmp);

        let bus = EventBus::new();
        bus.emit(Event::qa_run_started("r1", "test"));
        bus.emit(Event::test_failed("t1", "a.rs", "err"));
        bus.save_history(&tmp);

        let bus2 = EventBus::new();
        bus2.load_history(&tmp);
        assert_eq!(bus2.total_events(), 2);

        let _ = std::fs::remove_dir_all(&tmp);
    }

    #[test]
    fn max_history_enforced() {
        let mut bus = EventBus::new();
        bus.max_history = 5;

        for i in 0..20 {
            bus.emit(Event::test_failed(&format!("t{}", i), "a.rs", "err"));
        }

        assert_eq!(bus.total_events(), 5, "History should be capped at max_history");
    }
}
