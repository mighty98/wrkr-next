//! Shadow Walk — temporal DOM graph for accessibility auditing.
//!
//! The user browses their app normally while wrkr observes every action,
//! captures DOM snapshots, builds a temporal graph of states and transitions,
//! and runs layered analysis in real-time. The graph is replayable for regression.

use crate::browser::{BoundingBox, PageSnapshot};
use serde::{Deserialize, Serialize};
use std::collections::{HashMap, HashSet};
use std::time::{Duration, Instant, SystemTime};

use crate::element_fingerprint::ElementFingerprint;
use crate::input_vault::{InputValue, ManualStepReason, ReplayMode};

// ---------------------------------------------------------------------------
// Core types
// ---------------------------------------------------------------------------

pub type StateId = String;

/// A single captured DOM state during the shadow walk.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct DomState {
    pub id: StateId,
    pub url: String,
    pub dom_hash: u64,
    pub snapshot: PageSnapshot,
    #[serde(skip)]
    pub screenshot: Vec<u8>,
    pub analysis: StateAnalysis,
    pub captured_at: SystemTime,
}

/// Results of running all analysis layers on a single state.
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct StateAnalysis {
    pub findings: Vec<Finding>,
    pub wcag_criteria_checked: HashSet<String>,
    pub dom_nodes_analyzed: u32,
    pub dom_nodes_total: u32,
    pub layers_run: Vec<String>,
}

/// An individual accessibility or quality finding.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Finding {
    pub id: String,
    pub layer: AnalysisLayer,
    pub severity: FindingSeverity,
    pub wcag_criterion: Option<String>,
    pub message: String,
    pub element_selector: Option<String>,
    pub element_snippet: Option<String>,
    pub bounding_box: Option<BoundingBox>,
    pub suggestion: Option<String>,
    pub confidence: f64,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
pub enum AnalysisLayer {
    StaticAst,
    RenderedDom,
    Spatial,
    Behavioral,
    CrossState,
    LlmSubjective,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
pub enum FindingSeverity {
    Error,
    Warning,
    Info,
}

// ---------------------------------------------------------------------------
// Action / edge types
// ---------------------------------------------------------------------------

/// A user action that transitions between DOM states.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Action {
    pub kind: ActionKind,
    pub target: ElementFingerprint,
    pub value: Option<InputValue>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
pub enum ActionKind {
    Click,
    Fill,
    Navigate,
    Scroll,
    Hover,
    KeyPress,
    Submit,
    Focus,
    Blur,
}

/// An edge in the temporal DOM graph connecting two states via an action.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct StateEdge {
    pub from: StateId,
    pub to: StateId,
    pub action: Action,
    pub precondition: StatePrecondition,
    pub delta: DomDelta,
    pub replay_mode_flag: Option<ManualStepReason>,
    pub timestamp: SystemTime,
}

/// What changed between two DOM snapshots.
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct DomDelta {
    pub added_nodes: u32,
    pub removed_nodes: u32,
    pub modified_nodes: u32,
    pub url_changed: bool,
    pub new_url: Option<String>,
    pub new_elements: Vec<ElementSummary>,
}

/// Brief summary of a new element for real-time display.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ElementSummary {
    pub tag: String,
    pub role: Option<String>,
    pub text: Option<String>,
}

// ---------------------------------------------------------------------------
// Preconditions for replay
// ---------------------------------------------------------------------------

/// State-based precondition that must be met before replaying an action.
/// Uses DOM state observation, not arbitrary timeouts.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub enum StatePrecondition {
    /// Wait until the target element exists and is visible.
    ElementVisible(ElementFingerprint),
    /// Wait until the URL contains a substring.
    UrlContains(String),
    /// Wait until no DOM mutations for the given duration.
    DomStable(Duration),
    /// Wait until a specific element disappears (e.g., a loading spinner).
    ElementGone(ElementFingerprint),
    /// All sub-conditions must be met.
    And(Vec<StatePrecondition>),
    /// No precondition (immediate).
    None,
}

// ---------------------------------------------------------------------------
// Gap analysis from code graph
// ---------------------------------------------------------------------------

/// Report of states the user didn't visit, derived from the code graph.
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct GapReport {
    pub total_routes: u32,
    pub visited_routes: u32,
    pub unvisited_routes: Vec<RouteInfo>,
    pub total_components_with_states: u32,
    pub visited_component_states: u32,
    pub unvisited_states: Vec<ComponentStateInfo>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct RouteInfo {
    pub path: String,
    pub component: String,
    pub source_file: Option<String>,
    pub navigation_hint: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ComponentStateInfo {
    pub component: String,
    pub state_kind: UnvisitedStateKind,
    pub source_file: Option<String>,
    pub source_line: Option<u32>,
    pub hint: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum UnvisitedStateKind {
    Modal,
    ErrorState,
    EmptyState,
    LoadingState,
    ConditionalRender,
}

// ---------------------------------------------------------------------------
// Walk coverage
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct WalkCoverage {
    pub wcag_criteria_total: u32,
    pub wcag_criteria_automated: u32,
    pub wcag_criteria_ai_assisted: u32,
    pub wcag_criteria_manual_needed: u32,
    pub dom_states_visited: u32,
    pub dom_states_total_from_graph: u32,
    pub dom_coverage_pct: f64,
    pub total_findings: FindingCounts,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct FindingCounts {
    pub errors: u32,
    pub warnings: u32,
    pub info: u32,
}

// ---------------------------------------------------------------------------
// The Temporal DOM Graph
// ---------------------------------------------------------------------------

/// The core data structure for a shadow walk session.
/// Stores every visited DOM state, every action that transitions between states,
/// gap analysis from the code graph, and aggregate coverage.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct TemporalDomGraph {
    pub walk_id: String,
    pub app_url: String,
    pub started_at: SystemTime,
    pub finished_at: Option<SystemTime>,
    pub states: Vec<DomState>,
    pub edges: Vec<StateEdge>,
    pub gap_report: GapReport,
    pub coverage: WalkCoverage,
    pub replay_mode: ReplayMode,
    /// Map from dom_hash → state index for deduplication.
    #[serde(skip)]
    state_index: HashMap<u64, usize>,
}

impl TemporalDomGraph {
    /// Create a new temporal DOM graph for a shadow walk session.
    pub fn new(app_url: String) -> Self {
        let walk_id = format!(
            "walk_{}",
            SystemTime::now()
                .duration_since(SystemTime::UNIX_EPOCH)
                .unwrap_or_default()
                .as_millis()
        );
        Self {
            walk_id,
            app_url,
            started_at: SystemTime::now(),
            finished_at: None,
            states: Vec::new(),
            edges: Vec::new(),
            gap_report: GapReport::default(),
            coverage: WalkCoverage { wcag_criteria_total: 87, ..Default::default() },
            replay_mode: ReplayMode::FullAuto,
            state_index: HashMap::new(),
        }
    }

    /// Add a captured DOM state. Returns the state ID.
    /// If a state with the same dom_hash already exists, returns the existing
    /// state's ID (deduplication) without re-analyzing.
    pub fn add_state(&mut self, mut state: DomState) -> (StateId, bool) {
        if let Some(&existing_idx) = self.state_index.get(&state.dom_hash) {
            return (self.states[existing_idx].id.clone(), true);
        }

        let idx = self.states.len();
        state.id = format!("s{}", idx);
        let id = state.id.clone();

        self.state_index.insert(state.dom_hash, idx);
        self.states.push(state);
        self.coverage.dom_states_visited = self.states.len() as u32;

        (id, false)
    }

    /// Add a transition edge between two states.
    pub fn add_edge(&mut self, edge: StateEdge) {
        if edge.replay_mode_flag.is_some() {
            self.replay_mode = match &self.replay_mode {
                ReplayMode::FullAuto => ReplayMode::SemiAuto {
                    manual_steps: vec![self.edges.len()],
                    reasons: vec![format!("{:?}", edge.replay_mode_flag)],
                },
                ReplayMode::SemiAuto { manual_steps, reasons } => {
                    let mut steps = manual_steps.clone();
                    let mut rsns = reasons.clone();
                    steps.push(self.edges.len());
                    rsns.push(format!("{:?}", edge.replay_mode_flag));
                    ReplayMode::SemiAuto { manual_steps: steps, reasons: rsns }
                }
                other => other.clone(),
            };
        }
        self.edges.push(edge);
    }

    /// Compute a DOM content hash from a PageSnapshot for deduplication.
    /// Hashes all node tags + text + attributes, excluding volatile IDs/timestamps.
    pub fn hash_snapshot(snapshot: &PageSnapshot) -> u64 {
        use std::hash::{Hash, Hasher};
        let mut hasher = std::collections::hash_map::DefaultHasher::new();
        hash_rendered_node(&snapshot.dom, &mut hasher);
        snapshot.url.hash(&mut hasher);
        hasher.finish()
    }

    /// Compute the DOM delta between two snapshots.
    pub fn compute_delta(before: &PageSnapshot, after: &PageSnapshot) -> DomDelta {
        let before_tags = collect_node_tags(&before.dom);
        let after_tags = collect_node_tags(&after.dom);

        let before_set: HashSet<&str> = before_tags.iter().map(|s| s.as_str()).collect();
        let after_set: HashSet<&str> = after_tags.iter().map(|s| s.as_str()).collect();

        let added = after_tags.len().saturating_sub(before_tags.len());
        let removed = before_tags.len().saturating_sub(after_tags.len());

        let new_tags: Vec<_> = after_set.difference(&before_set).collect();
        let new_elements = new_tags
            .iter()
            .take(20)
            .map(|tag| ElementSummary {
                tag: tag.to_string(),
                role: None,
                text: None,
            })
            .collect();

        DomDelta {
            added_nodes: added as u32,
            removed_nodes: removed as u32,
            modified_nodes: 0,
            url_changed: before.url != after.url,
            new_url: if before.url != after.url { Some(after.url.clone()) } else { None },
            new_elements,
        }
    }

    /// Check if a DOM change is "significant" enough to auto-capture.
    /// Significant = navigation, modal open, or >20% node count change.
    pub fn is_significant_change(before: &PageSnapshot, after: &PageSnapshot) -> bool {
        if before.url != after.url {
            return true;
        }
        let before_count = before.total_nodes;
        let after_count = after.total_nodes;
        if before_count == 0 {
            return after_count > 0;
        }
        let diff = (after_count as f64 - before_count as f64).abs();
        let pct = diff / before_count as f64;
        pct > 0.20
    }

    /// Finish the walk, setting the end timestamp.
    pub fn finish(&mut self) {
        self.finished_at = Some(SystemTime::now());
        self.update_coverage();
    }

    /// Update aggregate coverage from state analyses.
    pub fn update_coverage(&mut self) {
        let mut all_criteria = HashSet::new();
        let mut total_findings = FindingCounts::default();

        for state in &self.states {
            all_criteria.extend(state.analysis.wcag_criteria_checked.iter().cloned());
            for f in &state.analysis.findings {
                match f.severity {
                    FindingSeverity::Error => total_findings.errors += 1,
                    FindingSeverity::Warning => total_findings.warnings += 1,
                    FindingSeverity::Info => total_findings.info += 1,
                }
            }
        }

        self.coverage.wcag_criteria_automated = all_criteria
            .iter()
            .filter(|c| !c.starts_with("llm:"))
            .count() as u32;
        self.coverage.wcag_criteria_ai_assisted = all_criteria
            .iter()
            .filter(|c| c.starts_with("llm:"))
            .count() as u32;
        self.coverage.total_findings = total_findings;

        if self.coverage.dom_states_total_from_graph > 0 {
            self.coverage.dom_coverage_pct = self.coverage.dom_states_visited as f64
                / self.coverage.dom_states_total_from_graph as f64
                * 100.0;
        }
    }

    /// Get the action sequence to reach a specific state from the root.
    /// Returns None if the state is unreachable from recorded edges.
    pub fn path_to_state(&self, target: &StateId) -> Option<Vec<&StateEdge>> {
        if self.states.is_empty() {
            return None;
        }
        let root = &self.states[0].id;
        if root == target {
            return Some(Vec::new());
        }
        // BFS to find shortest path
        let mut visited: HashSet<&str> = HashSet::new();
        let mut queue: std::collections::VecDeque<(&str, Vec<&StateEdge>)> =
            std::collections::VecDeque::new();
        visited.insert(root);
        queue.push_back((root, Vec::new()));

        while let Some((current, path)) = queue.pop_front() {
            for edge in &self.edges {
                if edge.from == current && !visited.contains(edge.to.as_str()) {
                    let mut new_path = path.clone();
                    new_path.push(edge);
                    if edge.to == *target {
                        return Some(new_path);
                    }
                    visited.insert(&edge.to);
                    queue.push_back((&edge.to, new_path));
                }
            }
        }
        None
    }

    /// Serialize the walk to compressed JSON for persistence.
    pub fn to_compressed_json(&self) -> anyhow::Result<Vec<u8>> {
        let json = serde_json::to_vec(self)?;
        use flate2::write::GzEncoder;
        use flate2::Compression;
        use std::io::Write;
        let mut encoder = GzEncoder::new(Vec::new(), Compression::fast());
        encoder.write_all(&json)?;
        Ok(encoder.finish()?)
    }

    /// Deserialize a walk from compressed JSON.
    pub fn from_compressed_json(data: &[u8]) -> anyhow::Result<Self> {
        use flate2::read::GzDecoder;
        use std::io::Read;
        let mut decoder = GzDecoder::new(data);
        let mut json = Vec::new();
        decoder.read_to_end(&mut json)?;
        let mut graph: Self = serde_json::from_slice(&json)?;
        for (i, state) in graph.states.iter().enumerate() {
            graph.state_index.insert(state.dom_hash, i);
        }
        Ok(graph)
    }
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

fn hash_rendered_node<H: std::hash::Hasher>(node: &crate::browser::RenderedNode, hasher: &mut H) {
    use std::hash::Hash;
    node.tag.hash(hasher);
    node.text_content.hash(hasher);
    for (k, v) in &node.attributes {
        if k != "data-reactid" && k != "data-react-checksum" && !k.starts_with("__") {
            k.hash(hasher);
            v.hash(hasher);
        }
    }
    for child in &node.children {
        hash_rendered_node(child, hasher);
    }
}

fn collect_node_tags(node: &crate::browser::RenderedNode) -> Vec<String> {
    let mut tags = vec![node.tag.clone()];
    for child in &node.children {
        tags.extend(collect_node_tags(child));
    }
    tags
}

// ---------------------------------------------------------------------------
// Persistence helpers
// ---------------------------------------------------------------------------

/// Save a completed walk to `.wrkr/a11y-walks/`.
pub fn save_walk(project_root: &std::path::Path, graph: &TemporalDomGraph) -> anyhow::Result<()> {
    let walk_dir = project_root.join(".wrkr").join("a11y-walks");
    std::fs::create_dir_all(&walk_dir)?;
    let data = graph.to_compressed_json()?;
    let path = walk_dir.join(format!("{}.json.gz", graph.walk_id));
    wrkr_crypto::write_encrypted(&path, &data)?;
    tracing::info!(walk_id = %graph.walk_id, states = graph.states.len(), "saved shadow walk");
    Ok(())
}

/// Load a walk from `.wrkr/a11y-walks/`.
pub fn load_walk(
    project_root: &std::path::Path,
    walk_id: &str,
) -> anyhow::Result<TemporalDomGraph> {
    let path = project_root
        .join(".wrkr")
        .join("a11y-walks")
        .join(format!("{}.json.gz", walk_id));
    let data = wrkr_crypto::read_encrypted(&path)?;
    TemporalDomGraph::from_compressed_json(&data)
}

/// List all saved walks for a project.
pub fn list_walks(project_root: &std::path::Path) -> Vec<String> {
    let walk_dir = project_root.join(".wrkr").join("a11y-walks");
    let mut walks = Vec::new();
    if let Ok(entries) = std::fs::read_dir(&walk_dir) {
        for entry in entries.flatten() {
            if let Some(name) = entry.file_name().to_str() {
                if name.ends_with(".json.gz") {
                    walks.push(name.trim_end_matches(".json.gz").to_string());
                }
            }
        }
    }
    walks.sort();
    walks
}
