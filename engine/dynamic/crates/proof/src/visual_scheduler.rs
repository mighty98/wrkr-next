//! Visual test scheduler — cron-based scheduling, git-push triggers, Figma-change triggers,
//! diff-aware selective re-testing. Produces VisualRunConfig for the execution engine.

use crate::design_mapping::{DesignMapping, BrowserKind, StepsStatus, Viewport};
use crate::visual_discovery::VisualTestPlan;
use serde::{Deserialize, Serialize};
use std::collections::HashSet;
use std::path::Path;

// ═══════════════════════════════════════════════════════════════════════════
//  Configuration
// ═══════════════════════════════════════════════════════════════════════════

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct VisualScheduleConfig {
    /// Cron expression for scheduled runs (e.g. "0 2 * * *" = 2am daily)
    #[serde(default)]
    pub schedule: Option<String>,
    /// Run visual tests on git push
    #[serde(default)]
    pub run_on_push: bool,
    /// Run visual tests when Figma changes detected
    #[serde(default = "default_true")]
    pub run_on_figma_change: bool,
    /// Only re-test pages/components affected by changed files
    #[serde(default = "default_true")]
    pub diff_aware: bool,
    /// Max concurrent browser sessions
    #[serde(default = "default_concurrency")]
    pub max_concurrency: usize,
    /// Timeout per comparison in seconds
    #[serde(default = "default_timeout")]
    pub timeout_secs: u64,
}

fn default_true() -> bool {
    true
}
fn default_concurrency() -> usize {
    4
}
fn default_timeout() -> u64 {
    60
}

impl Default for VisualScheduleConfig {
    fn default() -> Self {
        Self {
            schedule: None,
            run_on_push: false,
            run_on_figma_change: true,
            diff_aware: true,
            max_concurrency: 4,
            timeout_secs: 60,
        }
    }
}

// ═══════════════════════════════════════════════════════════════════════════
//  Run Configuration
// ═══════════════════════════════════════════════════════════════════════════

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct VisualRunConfig {
    pub run_id: String,
    pub trigger: RunTrigger,
    pub mappings: Vec<String>, // mapping IDs to test
    pub viewports: Vec<Viewport>,
    pub browsers: Vec<BrowserKind>,
    pub timeout_secs: u64,
    pub max_concurrency: usize,
    pub diff_aware: bool,
    pub changed_files: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub enum RunTrigger {
    Scheduled { cron_expression: String },
    GitPush {
        commit_hash: String,
        changed_files: Vec<String>,
    },
    FigmaChange {
        file_key: String,
        affected_mappings: Vec<String>,
    },
    OnDemand { requested_by: String },
    Manual,
}

// ═══════════════════════════════════════════════════════════════════════════
//  Run History
// ═══════════════════════════════════════════════════════════════════════════

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct VisualRunResult {
    pub run_id: String,
    pub trigger: RunTrigger,
    pub started_at: u64,
    pub completed_at: Option<u64>,
    pub status: RunStatus,
    pub total_comparisons: usize,
    pub passed: usize,
    pub failed: usize,
    pub skipped: usize,
    pub aggregate_fidelity: f64,
    pub report_path: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub enum RunStatus {
    Pending,
    Running,
    Completed,
    Failed { error: String },
    Cancelled,
}

// ═══════════════════════════════════════════════════════════════════════════
//  Scheduler Logic
// ═══════════════════════════════════════════════════════════════════════════

/// Check if a cron expression matches the current time.
pub fn cron_matches_now(expression: &str) -> bool {
    let parts: Vec<&str> = expression.split_whitespace().collect();
    if parts.len() != 5 {
        return false;
    }

    let now = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap_or_default()
        .as_secs();

    // Simple cron: minute hour day month weekday
    let secs_in_day = now % 86400;
    let current_hour = (secs_in_day / 3600) as u32;
    let current_minute = ((secs_in_day % 3600) / 60) as u32;

    let minute_matches =
        parts[0] == "*" || parts[0].parse::<u32>().map_or(false, |m| m == current_minute);
    let hour_matches =
        parts[1] == "*" || parts[1].parse::<u32>().map_or(false, |h| h == current_hour);

    minute_matches && hour_matches
}

/// Build a run config based on the trigger.
pub fn build_run_config(
    trigger: RunTrigger,
    schedule_config: &VisualScheduleConfig,
    mappings: &[DesignMapping],
    plan: Option<&VisualTestPlan>,
) -> VisualRunConfig {
    let run_id = format!("vr-{}", unix_ts());

    let (selected_mappings, changed_files) = match &trigger {
        RunTrigger::GitPush { changed_files, .. } if schedule_config.diff_aware => {
            let affected = filter_affected_mappings(mappings, changed_files);
            (affected, changed_files.clone())
        }
        RunTrigger::FigmaChange { affected_mappings, .. } => {
            (affected_mappings.clone(), Vec::new())
        }
        _ => (
            mappings.iter().map(|m| m.id.clone()).collect(),
            Vec::new(),
        ),
    };

    let viewports = plan.map(|p| p.viewports.clone()).unwrap_or_else(|| {
        vec![Viewport {
            name: "Desktop".into(),
            width: 1440,
            height: 900,
            device_scale_factor: 1.0,
        }]
    });
    let browsers = plan
        .map(|p| p.browsers.clone())
        .unwrap_or_else(|| vec![BrowserKind::Chromium]);

    VisualRunConfig {
        run_id,
        trigger,
        mappings: selected_mappings,
        viewports,
        browsers,
        timeout_secs: schedule_config.timeout_secs,
        max_concurrency: schedule_config.max_concurrency,
        diff_aware: schedule_config.diff_aware,
        changed_files,
    }
}

/// Filter mappings to only those affected by changed files.
fn filter_affected_mappings(mappings: &[DesignMapping], changed_files: &[String]) -> Vec<String> {
    if changed_files.is_empty() {
        return mappings.iter().map(|m| m.id.clone()).collect();
    }

    mappings
        .iter()
        .filter(|m| {
            // Include mapping if:
            // 1. Its target URL contains any changed file's component name
            // 2. Its component_hash changed
            // 3. Any element match references changed files
            // For now: include all mappings that have element matches or NeedsRelearn
            match &m.steps_status {
                StepsStatus::NeedsRelearn => true,
                _ => changed_files.iter().any(|f| {
                    let comp = extract_component_name(f);
                    m.target_url.to_lowercase().contains(&comp)
                        || m.name.to_lowercase().contains(&comp)
                }),
            }
        })
        .map(|m| m.id.clone())
        .collect()
}

fn extract_component_name(file_path: &str) -> String {
    std::path::Path::new(file_path)
        .file_stem()
        .unwrap_or_default()
        .to_string_lossy()
        .to_lowercase()
}

// ═══════════════════════════════════════════════════════════════════════════
//  Persistence
// ═══════════════════════════════════════════════════════════════════════════

const RUNS_FILE: &str = ".wrkr/visual/run_history.json";
const SCHEDULE_FILE: &str = ".wrkr/visual/schedule_config.json";

pub fn load_run_history(project_root: &Path) -> Vec<VisualRunResult> {
    let path = project_root.join(RUNS_FILE);
    std::fs::read_to_string(&path)
        .ok()
        .and_then(|d| serde_json::from_str(&d).ok())
        .unwrap_or_default()
}

pub fn save_run_history(project_root: &Path, history: &[VisualRunResult]) {
    let path = project_root.join(RUNS_FILE);
    if let Some(parent) = path.parent() {
        let _ = std::fs::create_dir_all(parent);
    }
    if let Ok(data) = serde_json::to_string_pretty(history) {
        let _ = std::fs::write(&path, data);
    }
}

pub fn append_run(project_root: &Path, result: VisualRunResult) {
    let mut history = load_run_history(project_root);
    history.push(result);
    // Keep last 100 runs
    if history.len() > 100 {
        history.drain(0..history.len() - 100);
    }
    save_run_history(project_root, &history);
}

pub fn load_schedule_config(project_root: &Path) -> VisualScheduleConfig {
    let path = project_root.join(SCHEDULE_FILE);
    std::fs::read_to_string(&path)
        .ok()
        .and_then(|d| serde_json::from_str(&d).ok())
        .unwrap_or_default()
}

pub fn save_schedule_config(project_root: &Path, config: &VisualScheduleConfig) {
    let path = project_root.join(SCHEDULE_FILE);
    if let Some(parent) = path.parent() {
        let _ = std::fs::create_dir_all(parent);
    }
    if let Ok(data) = serde_json::to_string_pretty(config) {
        let _ = std::fs::write(&path, data);
    }
}

fn unix_ts() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap_or_default()
        .as_secs()
}
