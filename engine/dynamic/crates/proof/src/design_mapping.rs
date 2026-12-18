//! Design mapping — unified schema for Figma-sourced and screenshot-baseline design verification.
//! Each DesignMapping links a design source (Figma frame or captured baseline) to an app URL,
//! with recorded steps to reach the target state, element matches, and comparison config.

use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::path::{Path, PathBuf};

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct DesignMapping {
    pub id: String,
    pub name: String,
    pub source: DesignSource,
    pub target_url: String,
    pub element_matches: Vec<ElementMatch>,
    pub steps: Vec<RecordedStep>,
    pub steps_status: StepsStatus,
    pub viewports: Vec<Viewport>,
    pub browsers: Vec<BrowserKind>,
    pub profile: ComparisonProfile,
    pub component_hash: Option<u64>,
    pub last_compared: Option<u64>,
    pub last_source_modified: Option<String>,
    pub billable: bool,
    /// Discovered or manually defined states to test for this mapping
    #[serde(default)]
    pub states: Vec<String>,
    /// Themes to test (e.g. ["light", "dark"])
    #[serde(default)]
    pub themes: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub enum DesignSource {
    Figma {
        file_key: String,
        node_id: String,
        node_name: String,
        variant_props: Option<HashMap<String, String>>,
        cached_node_tree: Option<PathBuf>,
        cached_export_png: Option<PathBuf>,
    },
    Baseline {
        screenshot_png: PathBuf,
        dom_snapshot: PathBuf,
        computed_styles: PathBuf,
        captured_at: u64,
        captured_viewport: Viewport,
    },
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub enum StepsStatus {
    Learned,
    NeedsRelearn,
    None,
}

impl Default for StepsStatus {
    fn default() -> Self {
        Self::None
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ElementMatch {
    pub source_element_id: String,
    pub dom_selector: String,
    pub confidence: f64,
    pub confirmed: bool,
    pub match_method: MatchMethod,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub enum MatchMethod {
    TextContent,
    TestId,
    ComponentName,
    StructuralPosition,
    BoundingBoxProximity,
    UserConfirmed,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct RecordedStep {
    pub action: StepAction,
    pub selector: String,
    pub value: Option<String>,
    pub timestamp_ms: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub enum StepAction {
    Navigate { url: String },
    Click,
    Fill,
    Select,
    Hover,
    Wait { ms: u64 },
    WaitForSelector,
    Scroll { direction: String },
    Keypress { key: String },
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Viewport {
    pub name: String,
    pub width: u32,
    pub height: u32,
    pub device_scale_factor: f32,
}

impl Default for Viewport {
    fn default() -> Self {
        Self {
            name: "Desktop".to_string(),
            width: 1440,
            height: 900,
            device_scale_factor: 1.0,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub enum BrowserKind {
    Chromium,
    Firefox,
    WebKit,
}

impl Default for BrowserKind {
    fn default() -> Self {
        Self::Chromium
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub enum ComparisonProfile {
    Strict,
    Dev,
    Lenient,
}

impl Default for ComparisonProfile {
    fn default() -> Self {
        Self::Dev
    }
}

impl ComparisonProfile {
    pub fn pixel_threshold(&self) -> f64 {
        match self {
            Self::Strict => 1.0,
            Self::Dev => 8.0,
            Self::Lenient => 15.0,
        }
    }
    pub fn delta_e_threshold(&self) -> f64 {
        match self {
            Self::Strict => 3.0,
            Self::Dev => 5.0,
            Self::Lenient => 8.0,
        }
    }
    pub fn css_props_mode(&self) -> CssPropsMode {
        match self {
            Self::Strict => CssPropsMode::All,
            Self::Dev => CssPropsMode::Key,
            Self::Lenient => CssPropsMode::Key,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub enum CssPropsMode {
    All,
    Key,
}

// ── Persistence ─────────────────────────────────────────────────────────────

const MAPPINGS_FILE: &str = ".wrkr/visual/design_mappings.json";

pub fn load_mappings(project_root: &Path) -> Vec<DesignMapping> {
    let path = project_root.join(MAPPINGS_FILE);
    if !path.exists() {
        return Vec::new();
    }
    match std::fs::read_to_string(&path) {
        Ok(data) => serde_json::from_str(&data).unwrap_or_default(),
        Err(_) => Vec::new(),
    }
}

pub fn save_mappings(project_root: &Path, mappings: &[DesignMapping]) {
    let path = project_root.join(MAPPINGS_FILE);
    if let Some(parent) = path.parent() {
        let _ = std::fs::create_dir_all(parent);
    }
    if let Ok(data) = serde_json::to_string_pretty(mappings) {
        let _ = std::fs::write(&path, data);
    }
}

pub fn get_mapping(project_root: &Path, id: &str) -> Option<DesignMapping> {
    load_mappings(project_root)
        .into_iter()
        .find(|m| m.id == id)
}

pub fn upsert_mapping(project_root: &Path, mapping: DesignMapping) {
    let mut mappings = load_mappings(project_root);
    if let Some(pos) = mappings.iter().position(|m| m.id == mapping.id) {
        mappings[pos] = mapping;
    } else {
        mappings.push(mapping);
    }
    save_mappings(project_root, &mappings);
}

pub fn delete_mapping(project_root: &Path, id: &str) -> bool {
    let mut mappings = load_mappings(project_root);
    let len_before = mappings.len();
    mappings.retain(|m| m.id != id);
    save_mappings(project_root, &mappings);
    mappings.len() < len_before
}

/// Average fidelity score (0-100) across all DesignMappings. Returns None if no mappings.
pub fn average_fidelity_score(project_root: &Path) -> Option<f64> {
    let mappings = load_mappings(project_root);
    if mappings.is_empty() {
        return None;
    }
    let mut total = 0.0;
    let mut count = 0;
    for m in &mappings {
        if m.element_matches.is_empty() {
            continue;
        }
        let avg: f64 = m.element_matches.iter().map(|e| e.confidence).sum::<f64>()
            / m.element_matches.len() as f64;
        total += avg * 100.0; // confidence is 0-1, convert to 0-100
        count += 1;
    }
    if count == 0 {
        None
    } else {
        Some(total / count as f64)
    }
}
