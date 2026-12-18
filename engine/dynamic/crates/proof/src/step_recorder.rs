//! Step recorder — Scout-style learn-by-demonstration for reaching UI states.
//! Records user interactions (click, fill, hover, etc.) with stable selectors,
//! persists them per DesignMapping, and replays them in headless browsers.

use serde::{Deserialize, Serialize};

pub use crate::design_mapping::{RecordedStep, StepAction, StepsStatus};

/// A recording session — collects steps between start and stop.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct RecordingSession {
    pub mapping_id: String,
    pub steps: Vec<RecordedStep>,
    pub started_at: u64,
    pub base_url: String,
}

/// Information about a DOM element sent from the overlay script.
/// Extra fields from the overlay (e.g. computed_styles) are ignored during deserialization.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ElementInfo {
    pub tag: String,
    pub id: Option<String>,
    pub class_name: Option<String>,
    pub test_id: Option<String>,
    pub aria_label: Option<String>,
    pub text_content: Option<String>,
    pub xpath: String,
    pub css_selector: String,
    pub bounding_box: Option<BoundingBoxInfo>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct BoundingBoxInfo {
    pub x: f64,
    pub y: f64,
    pub width: f64,
    pub height: f64,
}

/// Generate a stable selector for an element, prioritizing stability.
/// Priority: data-testid > id > aria-label > unique class+tag > nth-child path
pub fn stable_selector(info: &ElementInfo) -> String {
    if let Some(tid) = &info.test_id {
        return format!("[data-testid=\"{}\"]", tid);
    }
    if let Some(id) = &info.id {
        if !id.is_empty() && !id.contains(':') && !id.starts_with("__") {
            return format!("#{}", id);
        }
    }
    if let Some(label) = &info.aria_label {
        if !label.is_empty() {
            return format!("[aria-label=\"{}\"]", label);
        }
    }
    // Fall back to CSS selector from overlay
    if !info.css_selector.is_empty() {
        return info.css_selector.clone();
    }
    // Last resort: xpath
    info.xpath.clone()
}

/// Convert raw event data from the overlay script into a RecordedStep.
pub fn event_to_step(
    event_type: &str,
    element: &ElementInfo,
    value: Option<String>,
    timestamp_ms: u64,
) -> RecordedStep {
    let selector = stable_selector(element);
    let action = match event_type {
        "click" => StepAction::Click,
        "fill" | "input" => StepAction::Fill,
        "select" | "change" => StepAction::Select,
        "hover" | "mouseenter" => StepAction::Hover,
        "keypress" | "keydown" => StepAction::Keypress {
            key: value.clone().unwrap_or_default(),
        },
        "scroll" => StepAction::Scroll {
            direction: value.clone().unwrap_or_else(|| "down".to_string()),
        },
        "navigate" => StepAction::Navigate {
            url: value.clone().unwrap_or_default(),
        },
        _ => StepAction::Click,
    };
    RecordedStep {
        action,
        selector,
        value,
        timestamp_ms,
    }
}

/// Validate that recorded steps can be replayed.
/// Returns list of selectors that couldn't be found in the current DOM snapshot.
pub fn validate_steps(steps: &[RecordedStep], dom_html: &str) -> Vec<String> {
    let mut missing = Vec::new();
    for step in steps {
        // Simple validation: check if selector appears in HTML
        // Full validation requires actual browser replay
        if !step.selector.is_empty()
            && !matches!(
                &step.action,
                StepAction::Navigate { .. } | StepAction::Wait { .. }
            )
        {
            let sel = &step.selector;
            // Check for id, data-testid, or aria-label in the HTML
            let found = if sel.starts_with('#') {
                let id = sel.trim_start_matches('#');
                dom_html.contains(&format!("id=\"{}\"", id))
            } else if sel.starts_with("[data-testid=") {
                dom_html.contains(sel.trim_start_matches('[').trim_end_matches(']'))
            } else {
                true // can't validate complex selectors without a real browser
            };
            if !found {
                missing.push(sel.clone());
            }
        }
    }
    missing
}

/// Generate Playwright-compatible code to replay steps.
pub fn steps_to_playwright(steps: &[RecordedStep], base_url: &str) -> String {
    let mut code = String::new();
    code.push_str(&format!("  await page.goto('{}');\n", base_url));
    code.push_str("  await page.waitForLoadState('networkidle');\n");

    for step in steps {
        match &step.action {
            StepAction::Navigate { url } => {
                code.push_str(&format!("  await page.goto('{}');\n", url));
                code.push_str("  await page.waitForLoadState('networkidle');\n");
            }
            StepAction::Click => {
                code.push_str(&format!("  await page.click('{}');\n", step.selector));
            }
            StepAction::Fill => {
                let val = step.value.as_deref().unwrap_or("");
                code.push_str(&format!("  await page.fill('{}', '{}');\n", step.selector, val));
            }
            StepAction::Select => {
                let val = step.value.as_deref().unwrap_or("");
                code.push_str(&format!(
                    "  await page.selectOption('{}', '{}');\n",
                    step.selector, val
                ));
            }
            StepAction::Hover => {
                code.push_str(&format!("  await page.hover('{}');\n", step.selector));
            }
            StepAction::Wait { ms } => {
                code.push_str(&format!("  await page.waitForTimeout({});\n", ms));
            }
            StepAction::WaitForSelector => {
                code.push_str(&format!(
                    "  await page.waitForSelector('{}');\n",
                    step.selector
                ));
            }
            StepAction::Scroll { direction } => {
                let delta = if direction == "up" { -300 } else { 300 };
                code.push_str(&format!("  await page.mouse.wheel(0, {});\n", delta));
            }
            StepAction::Keypress { key } => {
                code.push_str(&format!("  await page.keyboard.press('{}');\n", key));
            }
        }
        code.push_str("  await page.waitForTimeout(300);\n");
    }
    code
}

/// Compress steps: merge consecutive waits, remove redundant hovers before clicks, etc.
pub fn optimize_steps(steps: Vec<RecordedStep>) -> Vec<RecordedStep> {
    let mut result: Vec<RecordedStep> = Vec::new();
    for step in steps {
        // Skip hover if next step is click on same element
        if matches!(&step.action, StepAction::Hover) {
            // Keep it — hovers can be important for popups/tooltips
        }
        // Merge consecutive waits
        if matches!(&step.action, StepAction::Wait { .. }) {
            if let Some(last) = result.last_mut() {
                if let StepAction::Wait { ms: last_ms } = &mut last.action {
                    if let StepAction::Wait { ms } = &step.action {
                        *last_ms += ms;
                        continue;
                    }
                }
            }
        }
        result.push(step);
    }
    result
}
