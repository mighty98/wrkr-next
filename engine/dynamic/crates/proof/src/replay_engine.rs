//! Replay Engine — autonomous re-walk of a shadow walk's temporal DOM graph.
//!
//! Replays use state-based preconditions (not timers), 6-tier element
//! fingerprint resolution with confidence scoring, DOM drift detection,
//! and semi-auto pause/resume for non-replayable steps (SSO, 2FA, CAPTCHA).

use crate::browser::{PageSnapshot, BoundingBox};
use crate::element_fingerprint::{
    build_candidates, CandidateNode, ElementFingerprint, ResolvedElement, ResolutionTier,
};
use crate::input_vault::{InputValue, InputVaultStore, ManualStepReason, ReplayMode, VaultError};
use crate::shadow_walk::{
    DomState, FindingSeverity, StateEdge, StatePrecondition, TemporalDomGraph, WalkCoverage,
};
use serde::{Deserialize, Serialize};
use std::time::{Duration, Instant, SystemTime};

// ---------------------------------------------------------------------------
// Replay configuration
// ---------------------------------------------------------------------------

#[derive(Debug, Clone)]
pub struct ReplayConfig {
    /// Maximum time to wait for a precondition before failing.
    pub precondition_timeout: Duration,
    /// Interval between precondition polls.
    pub poll_interval: Duration,
    /// Minimum fingerprint confidence to proceed without pausing.
    pub confidence_threshold: f64,
    /// Minimum DOM similarity (0.0–1.0) to continue without pausing.
    pub drift_threshold: f64,
    /// Viewport override for responsive replay (None = use original).
    pub viewport_override: Option<ViewportSize>,
    /// Emulation mode for replay.
    pub emulation: EmulationMode,
    /// Whether to run analysis layers during replay.
    pub run_analysis: bool,
}

impl Default for ReplayConfig {
    fn default() -> Self {
        Self {
            precondition_timeout: Duration::from_secs(30),
            poll_interval: Duration::from_millis(500),
            confidence_threshold: ElementFingerprint::PAUSE_THRESHOLD,
            drift_threshold: 0.50,
            viewport_override: None,
            emulation: EmulationMode::Default,
            run_analysis: true,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ViewportSize {
    pub width: u32,
    pub height: u32,
}

/// Standard responsive breakpoints for re-audit.
pub const RESPONSIVE_VIEWPORTS: &[ViewportSize] = &[
    ViewportSize { width: 320, height: 568 },
    ViewportSize { width: 375, height: 812 },
    ViewportSize { width: 768, height: 1024 },
    ViewportSize { width: 1024, height: 768 },
    ViewportSize { width: 1440, height: 900 },
];

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum EmulationMode {
    Default,
    ReducedMotion,
    DarkMode,
    HighContrast,
    ForcedColors,
    Zoom200,
    Zoom400,
}

// ---------------------------------------------------------------------------
// Replay step
// ---------------------------------------------------------------------------

/// A single step in a replay execution, combining the original edge
/// with runtime resolution and precondition data.
#[derive(Debug, Clone)]
pub struct ReplayStep {
    pub edge_index: usize,
    pub edge: StateEdge,
    pub resolved_target: Option<ResolvedElement>,
    pub precondition_met: bool,
    pub precondition_wait_ms: u64,
    pub action_succeeded: bool,
    pub drift_score: f64,
    pub status: StepStatus,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum StepStatus {
    Pending,
    Running,
    Succeeded,
    /// Precondition timed out.
    PreconditionTimeout,
    /// Element could not be found with sufficient confidence.
    ElementNotFound,
    /// DOM drifted too far from expected state.
    DriftDetected,
    /// Manual step — paused for human intervention.
    PausedManual,
    /// Action failed (e.g., element not clickable).
    ActionFailed,
    /// Skipped by user.
    Skipped,
}

// ---------------------------------------------------------------------------
// Replay session
// ---------------------------------------------------------------------------

/// A complete replay session tracking all steps and their outcomes.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ReplaySession {
    pub replay_id: String,
    pub walk_id: String,
    pub config: ReplayConfigSummary,
    pub started_at: SystemTime,
    pub finished_at: Option<SystemTime>,
    pub steps: Vec<ReplayStepResult>,
    pub status: ReplaySessionStatus,
    pub findings_diff: Option<FindingsDiff>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum ReplaySessionStatus {
    Running,
    Completed,
    PausedForManualStep,
    Failed,
    Aborted,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ReplayConfigSummary {
    pub viewport: Option<ViewportSize>,
    pub emulation: EmulationMode,
    pub confidence_threshold: f64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ReplayStepResult {
    pub step_index: usize,
    pub from_state: String,
    pub to_state: String,
    pub action_kind: String,
    pub target_description: String,
    pub resolution_tier: Option<String>,
    pub confidence: f64,
    pub status: StepStatus,
    pub duration_ms: u64,
    pub error: Option<String>,
}

/// Comparison of findings between the original walk and a replay.
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct FindingsDiff {
    pub new_findings: u32,
    pub resolved_findings: u32,
    pub unchanged_findings: u32,
    pub new_errors: Vec<String>,
    pub resolved_errors: Vec<String>,
}

// ---------------------------------------------------------------------------
// Drift detection
// ---------------------------------------------------------------------------

/// Compare two DOM snapshots and return a similarity score (0.0–1.0).
/// Uses a tag-bag comparison: count occurrences of each tag name
/// and compute Jaccard-like similarity.
pub fn dom_similarity(expected: &PageSnapshot, actual: &PageSnapshot) -> f64 {
    let expected_tags = count_tags(&expected.dom);
    let actual_tags = count_tags(&actual.dom);

    let all_tags: std::collections::HashSet<&str> = expected_tags
        .keys()
        .chain(actual_tags.keys())
        .map(|s| s.as_str())
        .collect();

    if all_tags.is_empty() {
        return 1.0;
    }

    let mut intersection = 0u64;
    let mut union = 0u64;
    for tag in &all_tags {
        let e = *expected_tags.get(*tag).unwrap_or(&0);
        let a = *actual_tags.get(*tag).unwrap_or(&0);
        intersection += e.min(a) as u64;
        union += e.max(a) as u64;
    }

    if union == 0 {
        return 1.0;
    }
    intersection as f64 / union as f64
}

fn count_tags(node: &crate::browser::RenderedNode) -> std::collections::HashMap<String, u32> {
    let mut counts = std::collections::HashMap::new();
    count_tags_recursive(node, &mut counts);
    counts
}

fn count_tags_recursive(
    node: &crate::browser::RenderedNode,
    counts: &mut std::collections::HashMap<String, u32>,
) {
    *counts.entry(node.tag.clone()).or_default() += 1;
    for child in &node.children {
        count_tags_recursive(child, counts);
    }
}

// ---------------------------------------------------------------------------
// Precondition evaluation
// ---------------------------------------------------------------------------

/// Check if a precondition is met against the current page state.
/// Returns true if the condition is satisfied.
pub fn evaluate_precondition(
    precondition: &StatePrecondition,
    current_url: &str,
    candidates: &[CandidateNode],
    dom_stable_since: Option<Instant>,
) -> bool {
    match precondition {
        StatePrecondition::None => true,
        StatePrecondition::UrlContains(fragment) => current_url.contains(fragment),
        StatePrecondition::ElementVisible(fp) => fp.resolve(candidates).is_some(),
        StatePrecondition::ElementGone(fp) => fp.resolve(candidates).is_none(),
        StatePrecondition::DomStable(duration) => {
            dom_stable_since
                .map(|t| t.elapsed() >= *duration)
                .unwrap_or(false)
        }
        StatePrecondition::And(conditions) => conditions
            .iter()
            .all(|c| evaluate_precondition(c, current_url, candidates, dom_stable_since)),
    }
}

// ---------------------------------------------------------------------------
// Self-healing selector cascade
// ---------------------------------------------------------------------------

/// Attempt to resolve an element fingerprint, including code-graph-backed
/// self-healing when the component source has changed.
///
/// `graph_resolver` is an optional closure that, given a component symbol,
/// returns the current source code of that component for re-analysis.
pub fn resolve_with_healing(
    fingerprint: &ElementFingerprint,
    candidates: &[CandidateNode],
    graph_resolver: Option<&dyn Fn(&str) -> Option<String>>,
) -> Option<ResolvedElement> {
    // Try standard cascade first
    if let Some(resolved) = fingerprint.resolve(candidates) {
        return Some(resolved);
    }

    // Code graph self-healing (tier 6)
    if let (Some(symbol), Some(resolver)) = (&fingerprint.component_symbol, &graph_resolver) {
        if let Some(_new_source) = resolver(symbol) {
            if fingerprint.component_hash.is_some() {
                // Component exists but source changed. Try matching within
                // the component's DOM subtree by semantic properties.
                let semantic_matches: Vec<_> = candidates
                    .iter()
                    .filter(|c| {
                        c.role == fingerprint.role
                            && (c.ax_name == fingerprint.ax_name
                                || normalized_contains(&c.text_content, &fingerprint.text_content))
                    })
                    .collect();

                if semantic_matches.len() == 1 {
                    let c = semantic_matches[0];
                    return Some(ResolvedElement {
                        node_id: c.node_id,
                        selector: c.selector.clone(),
                        confidence: ResolutionTier::CodeGraphChanged.base_confidence(),
                        resolution_tier: ResolutionTier::CodeGraphChanged,
                        match_details: format!(
                            "graph-healed: {} (source changed)",
                            symbol
                        ),
                    });
                }
            }
        }
    }

    None
}

fn normalized_contains(haystack: &str, needle: &str) -> bool {
    if needle.is_empty() {
        return false;
    }
    let h = haystack.to_lowercase();
    let n = needle.to_lowercase();
    h.contains(&n)
}

// ---------------------------------------------------------------------------
// Replay orchestrator (the main replay loop)
// ---------------------------------------------------------------------------

/// Plan a replay: validate the walk graph and produce an ordered list
/// of replay steps with their preconditions and targets.
pub fn plan_replay(
    graph: &TemporalDomGraph,
    config: &ReplayConfig,
) -> Vec<ReplayStep> {
    graph
        .edges
        .iter()
        .enumerate()
        .map(|(i, edge)| ReplayStep {
            edge_index: i,
            edge: edge.clone(),
            resolved_target: None,
            precondition_met: false,
            precondition_wait_ms: 0,
            action_succeeded: false,
            drift_score: 1.0,
            status: if edge.replay_mode_flag.is_some() {
                StepStatus::PausedManual
            } else {
                StepStatus::Pending
            },
        })
        .collect()
}

/// Create a new replay session.
pub fn create_session(walk_id: &str, config: &ReplayConfig) -> ReplaySession {
    ReplaySession {
        replay_id: format!(
            "replay_{}",
            SystemTime::now()
                .duration_since(SystemTime::UNIX_EPOCH)
                .unwrap_or_default()
                .as_millis()
        ),
        walk_id: walk_id.to_string(),
        config: ReplayConfigSummary {
            viewport: config.viewport_override.clone(),
            emulation: config.emulation,
            confidence_threshold: config.confidence_threshold,
        },
        started_at: SystemTime::now(),
        finished_at: None,
        steps: Vec::new(),
        status: ReplaySessionStatus::Running,
        findings_diff: None,
    }
}

/// Record a step result into the replay session.
pub fn record_step(
    session: &mut ReplaySession,
    step: &ReplayStep,
    duration: Duration,
    error: Option<String>,
) {
    let target_desc = if !step.edge.action.target.ax_name.is_empty() {
        format!("{} \"{}\"", step.edge.action.target.tag, step.edge.action.target.ax_name)
    } else if !step.edge.action.target.text_content.is_empty() {
        format!("{} \"{}\"", step.edge.action.target.tag, step.edge.action.target.text_content)
    } else {
        step.edge.action.target.css_selector.clone()
    };

    session.steps.push(ReplayStepResult {
        step_index: step.edge_index,
        from_state: step.edge.from.clone(),
        to_state: step.edge.to.clone(),
        action_kind: format!("{:?}", step.edge.action.kind),
        target_description: target_desc,
        resolution_tier: step
            .resolved_target
            .as_ref()
            .map(|r| format!("{:?}", r.resolution_tier)),
        confidence: step
            .resolved_target
            .as_ref()
            .map(|r| r.confidence)
            .unwrap_or(0.0),
        status: step.status,
        duration_ms: duration.as_millis() as u64,
        error,
    });
}

/// Compute a findings diff between the original walk and a replay.
pub fn diff_findings(
    original: &TemporalDomGraph,
    replay_findings: &[crate::shadow_walk::Finding],
) -> FindingsDiff {
    let original_ids: std::collections::HashSet<String> = original
        .states
        .iter()
        .flat_map(|s| s.analysis.findings.iter())
        .map(|f| f.id.clone())
        .collect();

    let replay_ids: std::collections::HashSet<String> =
        replay_findings.iter().map(|f| f.id.clone()).collect();

    let new: Vec<String> = replay_ids.difference(&original_ids).cloned().collect();
    let resolved: Vec<String> = original_ids.difference(&replay_ids).cloned().collect();

    FindingsDiff {
        new_findings: new.len() as u32,
        resolved_findings: resolved.len() as u32,
        unchanged_findings: original_ids.intersection(&replay_ids).count() as u32,
        new_errors: new.iter().take(50).cloned().collect(),
        resolved_errors: resolved.iter().take(50).cloned().collect(),
    }
}
