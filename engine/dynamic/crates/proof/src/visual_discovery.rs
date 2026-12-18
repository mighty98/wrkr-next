//! Visual test surface auto-discovery — scans project routes, detects element states,
//! themes, and Figma variants to produce a VisualTestPlan matrix of all testable
//! (page, element, state, theme, viewport, browser) combinations.

use crate::design_mapping::{BrowserKind, DesignMapping, Viewport};
use serde::{Deserialize, Serialize};
use std::collections::{HashMap, HashSet};
use std::path::Path;

// ═══════════════════════════════════════════════════════════════════════════
//  Visual Test Plan — the output matrix
// ═══════════════════════════════════════════════════════════════════════════

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct VisualTestPlan {
    pub pages: Vec<DiscoveredPage>,
    pub themes: Vec<DiscoveredTheme>,
    pub viewports: Vec<Viewport>,
    pub browsers: Vec<BrowserKind>,
    pub total_combinations: usize,
    pub figma_coverage: f64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct DiscoveredPage {
    pub route: String,
    pub component_file: Option<String>,
    pub component_name: Option<String>,
    pub elements: Vec<DiscoveredElement>,
    pub is_dynamic: bool,
    pub seed_urls: Vec<String>,
    pub enabled: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct DiscoveredElement {
    pub selector: String,
    pub component_name: Option<String>,
    pub states: Vec<DiscoveredState>,
    pub figma_node_id: Option<String>,
    pub enabled: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct DiscoveredState {
    pub name: String,
    pub kind: StateKind,
    pub trigger: StateTrigger,
    pub enabled: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub enum StateKind {
    Default,
    Hover,
    Focus,
    Active,
    Disabled,
    Checked,
    Invalid,
    Empty,
    Loading,
    Error,
    Expanded,
    Collapsed,
    Selected,
    FigmaVariant {
        variant_name: String,
        variant_value: String,
    },
    Custom { name: String },
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub enum StateTrigger {
    CssPseudo(String),
    DispatchEvent { event_type: String },
    SetAttribute { attr: String, value: String },
    SetProperty { prop: String, value: String },
    InjectClass(String),
    FigmaVariant {
        property: String,
        value: String,
    },
    Custom { script: String },
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct DiscoveredTheme {
    pub name: String,
    pub detection_method: ThemeDetectionMethod,
    pub trigger: ThemeTrigger,
    pub enabled: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub enum ThemeDetectionMethod {
    PrefersColorScheme,
    DataAttribute(String),
    CssClass(String),
    CssVariables,
    FigmaVariantSet,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub enum ThemeTrigger {
    MediaQuery {
        feature: String,
        value: String,
    },
    SetAttribute {
        element: String,
        attr: String,
        value: String,
    },
    AddClass {
        element: String,
        class: String,
    },
    InjectCssVars(HashMap<String, String>),
}

// ═══════════════════════════════════════════════════════════════════════════
//  Route Scanner
// ═══════════════════════════════════════════════════════════════════════════

/// Scan project source for routes (React Router, Next.js pages, Vue Router, etc.)
pub fn scan_routes(
    project_root: &Path,
    sources: &HashMap<String, String>,
) -> Vec<DiscoveredPage> {
    let mut pages = Vec::new();

    // Detect framework
    let framework = detect_route_framework(project_root, sources);

    match framework.as_str() {
        "nextjs" => pages.extend(scan_nextjs_routes(project_root, sources)),
        "react-router" => pages.extend(scan_react_router_routes(sources)),
        "vue-router" => pages.extend(scan_vue_router_routes(sources)),
        _ => {
            // Fallback: look for any file-based routing or route definitions
            pages.extend(scan_generic_routes(sources));
        }
    }

    pages
}

fn detect_route_framework(
    project_root: &Path,
    sources: &HashMap<String, String>,
) -> String {
    // Check for Next.js (pages/ or app/ directory)
    let has_nextjs = project_root.join("pages").exists()
        || project_root.join("app").exists()
        || project_root.join("src/pages").exists()
        || project_root.join("src/app").exists();
    if has_nextjs {
        return "nextjs".to_string();
    }

    // Check for react-router in source
    for content in sources.values() {
        if content.contains("react-router")
            || content.contains("createBrowserRouter")
            || content.contains("<Route")
            || content.contains("useRoutes")
        {
            return "react-router".to_string();
        }
        if content.contains("vue-router") || content.contains("createRouter") {
            return "vue-router".to_string();
        }
    }
    "unknown".to_string()
}

fn scan_nextjs_routes(
    project_root: &Path,
    sources: &HashMap<String, String>,
) -> Vec<DiscoveredPage> {
    let mut pages = Vec::new();

    // Scan pages/ directory (Pages Router)
    for dir in &["pages", "src/pages"] {
        let pages_dir = project_root.join(dir);
        if pages_dir.exists() {
            scan_nextjs_dir(&pages_dir, "", &mut pages, sources);
        }
    }

    // Scan app/ directory (App Router)
    for dir in &["app", "src/app"] {
        let app_dir = project_root.join(dir);
        if app_dir.exists() {
            scan_nextjs_app_dir(&app_dir, "", &mut pages, sources);
        }
    }

    pages
}

fn scan_nextjs_dir(
    dir: &Path,
    prefix: &str,
    pages: &mut Vec<DiscoveredPage>,
    sources: &HashMap<String, String>,
) {
    if let Ok(entries) = std::fs::read_dir(dir) {
        for entry in entries.flatten() {
            let path = entry.path();
            let name = entry.file_name().to_string_lossy().to_string();

            if path.is_dir() && !name.starts_with('_') && !name.starts_with('.') {
                let new_prefix = format!("{}/{}", prefix, name);
                scan_nextjs_dir(&path, &new_prefix, pages, sources);
            } else if is_page_file(&name) && !name.starts_with('_') {
                let route = if name.starts_with("index") {
                    if prefix.is_empty() {
                        "/".to_string()
                    } else {
                        prefix.to_string()
                    }
                } else {
                    let stem = path
                        .file_stem()
                        .unwrap_or_default()
                        .to_string_lossy()
                        .to_string();
                    format!("{}/{}", prefix, stem)
                };

                let is_dynamic = route.contains('[');
                let normalized = route.replace('[', ":").replace(']', "");

                pages.push(DiscoveredPage {
                    route: normalized,
                    component_file: Some(path.to_string_lossy().to_string()),
                    component_name: None,
                    elements: Vec::new(),
                    is_dynamic,
                    seed_urls: if is_dynamic {
                        vec![route.replace("[id]", "1")]
                    } else {
                        vec![route.clone()]
                    },
                    enabled: true,
                });
            }
        }
    }
}

fn scan_nextjs_app_dir(
    dir: &Path,
    prefix: &str,
    pages: &mut Vec<DiscoveredPage>,
    sources: &HashMap<String, String>,
) {
    if let Ok(entries) = std::fs::read_dir(dir) {
        for entry in entries.flatten() {
            let path = entry.path();
            let name = entry.file_name().to_string_lossy().to_string();

            if path.is_dir() && !name.starts_with('_') && !name.starts_with('.') {
                let seg = if name.starts_with('(') { "" } else { &name };
                let new_prefix = if seg.is_empty() {
                    prefix.to_string()
                } else {
                    format!("{}/{}", prefix, seg)
                };
                scan_nextjs_app_dir(&path, &new_prefix, pages, sources);
            }

            let is_page = name == "page.tsx"
                || name == "page.jsx"
                || name == "page.ts"
                || name == "page.js";
            if is_page {
                let route = if prefix.is_empty() {
                    "/".to_string()
                } else {
                    prefix.to_string()
                };
                let is_dynamic = route.contains('[');

                pages.push(DiscoveredPage {
                    route: route.replace('[', ":").replace(']', ""),
                    component_file: Some(path.to_string_lossy().to_string()),
                    component_name: None,
                    elements: Vec::new(),
                    is_dynamic,
                    seed_urls: Vec::new(),
                    enabled: true,
                });
            }
        }
    }
}

fn scan_react_router_routes(sources: &HashMap<String, String>) -> Vec<DiscoveredPage> {
    let mut pages = Vec::new();

    for (file, content) in sources {
        // Look for <Route path="..." element={...} /> or path: "..."
        let mut offset = 0;
        while let Some(pos) = content[offset..].find("path=") {
            let abs = offset + pos;
            let after = &content[abs + 5..];

            // Extract the path value (quoted string)
            let route = if let Some(q) = after
                .strip_prefix('"')
                .or_else(|| after.strip_prefix("'"))
                .or_else(|| after.strip_prefix("{\""))
            {
                q.split(|c: char| c == '"' || c == '\'' || c == '}')
                    .next()
                    .unwrap_or("")
                    .to_string()
            } else {
                offset = abs + 5;
                continue;
            };

            if !route.is_empty() && route.starts_with('/') {
                let is_dynamic = route.contains(':');
                pages.push(DiscoveredPage {
                    route: route.clone(),
                    component_file: Some(file.clone()),
                    component_name: None,
                    elements: Vec::new(),
                    is_dynamic,
                    seed_urls: Vec::new(),
                    enabled: true,
                });
            }

            offset = abs + 5;
        }
    }

    // Deduplicate
    pages.sort_by(|a, b| a.route.cmp(&b.route));
    pages.dedup_by(|a, b| a.route == b.route);
    pages
}

fn scan_vue_router_routes(sources: &HashMap<String, String>) -> Vec<DiscoveredPage> {
    // Similar pattern matching for Vue Router config
    let mut pages = Vec::new();
    for (file, content) in sources {
        if !content.contains("createRouter") && !content.contains("routes") {
            continue;
        }
        let mut offset = 0;
        while let Some(pos) = content[offset..].find("path:") {
            let abs = offset + pos;
            let after = &content[abs + 5..].trim_start();
            let route = after
                .split(|c: char| c == '\'' || c == '"' || c == ',' || c == '}')
                .nth(1)
                .unwrap_or("")
                .to_string();
            if !route.is_empty() && route.starts_with('/') {
                pages.push(DiscoveredPage {
                    route: route.clone(),
                    component_file: Some(file.clone()),
                    component_name: None,
                    elements: Vec::new(),
                    is_dynamic: route.contains(':'),
                    seed_urls: Vec::new(),
                    enabled: true,
                });
            }
            offset = abs + 5;
        }
    }
    pages.sort_by(|a, b| a.route.cmp(&b.route));
    pages.dedup_by(|a, b| a.route == b.route);
    pages
}

fn scan_generic_routes(sources: &HashMap<String, String>) -> Vec<DiscoveredPage> {
    // Look for common patterns: express-style app.get('/path'), Flask @app.route, etc.
    let mut pages = Vec::new();
    for (file, content) in sources {
        // HTML files as pages
        if file.ends_with(".html") {
            let route = format!("/{}", file.trim_start_matches('/'));
            pages.push(DiscoveredPage {
                route,
                component_file: Some(file.clone()),
                component_name: None,
                elements: Vec::new(),
                is_dynamic: false,
                seed_urls: Vec::new(),
                enabled: true,
            });
        }
    }
    pages
}

fn is_page_file(name: &str) -> bool {
    name.ends_with(".tsx")
        || name.ends_with(".jsx")
        || name.ends_with(".ts")
        || name.ends_with(".js")
        || name.ends_with(".vue")
}

// ═══════════════════════════════════════════════════════════════════════════
//  State Detector
// ═══════════════════════════════════════════════════════════════════════════

/// Detect possible states for elements in a component file.
pub fn detect_states(source: &str) -> Vec<DiscoveredState> {
    let mut states = vec![DiscoveredState {
        name: "default".to_string(),
        kind: StateKind::Default,
        trigger: StateTrigger::CssPseudo("none".to_string()),
        enabled: true,
    }];

    // CSS pseudo-class detection
    let pseudo_map = [
        (
            ":hover",
            StateKind::Hover,
            StateTrigger::DispatchEvent {
                event_type: "mouseenter".to_string(),
            },
        ),
        (
            ":focus",
            StateKind::Focus,
            StateTrigger::DispatchEvent {
                event_type: "focus".to_string(),
            },
        ),
        (
            ":active",
            StateKind::Active,
            StateTrigger::DispatchEvent {
                event_type: "mousedown".to_string(),
            },
        ),
        (
            ":disabled",
            StateKind::Disabled,
            StateTrigger::SetAttribute {
                attr: "disabled".to_string(),
                value: "true".to_string(),
            },
        ),
        (
            ":checked",
            StateKind::Checked,
            StateTrigger::SetProperty {
                prop: "checked".to_string(),
                value: "true".to_string(),
            },
        ),
        (
            ":invalid",
            StateKind::Invalid,
            StateTrigger::InjectClass("is-invalid".to_string()),
        ),
    ];

    for (pseudo, kind, trigger) in pseudo_map {
        if source.contains(pseudo) {
            states.push(DiscoveredState {
                name: pseudo.trim_start_matches(':').to_string(),
                kind,
                trigger,
                enabled: true,
            });
        }
    }

    // Conditional render detection
    let conditional_patterns = [
        ("isLoading", "loading", StateKind::Loading),
        ("loading", "loading", StateKind::Loading),
        ("isError", "error", StateKind::Error),
        ("error", "error", StateKind::Error),
        ("isEmpty", "empty", StateKind::Empty),
        (".length === 0", "empty", StateKind::Empty),
        (".length===0", "empty", StateKind::Empty),
        ("expanded", "expanded", StateKind::Expanded),
        ("isExpanded", "expanded", StateKind::Expanded),
        ("collapsed", "collapsed", StateKind::Collapsed),
        ("isOpen", "expanded", StateKind::Expanded),
        ("selected", "selected", StateKind::Selected),
        ("isSelected", "selected", StateKind::Selected),
        ("disabled", "disabled", StateKind::Disabled),
        ("isDisabled", "disabled", StateKind::Disabled),
    ];

    for (pattern, name, kind) in conditional_patterns {
        if source.contains(pattern) {
            // Avoid duplicates
            if !states.iter().any(|s| s.name == name) {
                states.push(DiscoveredState {
                    name: name.to_string(),
                    kind,
                    trigger: StateTrigger::SetProperty {
                        prop: pattern.to_string(),
                        value: "true".to_string(),
                    },
                    enabled: true,
                });
            }
        }
    }

    states
}

/// Detect Figma component variants as testable states.
pub fn detect_figma_variant_states(
    figma_variants: &HashMap<String, Vec<String>>,
) -> Vec<DiscoveredState> {
    let mut states = Vec::new();
    for (prop, values) in figma_variants {
        for value in values {
            states.push(DiscoveredState {
                name: format!("{}={}", prop, value),
                kind: StateKind::FigmaVariant {
                    variant_name: prop.clone(),
                    variant_value: value.clone(),
                },
                trigger: StateTrigger::FigmaVariant {
                    property: prop.clone(),
                    value: value.clone(),
                },
                enabled: true,
            });
        }
    }
    states
}

// ═══════════════════════════════════════════════════════════════════════════
//  Theme Detector
// ═══════════════════════════════════════════════════════════════════════════

/// Detect themes supported by the project.
pub fn detect_themes(
    project_root: &Path,
    sources: &HashMap<String, String>,
) -> Vec<DiscoveredTheme> {
    let mut themes = Vec::new();

    // Always include light (default)
    themes.push(DiscoveredTheme {
        name: "light".to_string(),
        detection_method: ThemeDetectionMethod::PrefersColorScheme,
        trigger: ThemeTrigger::MediaQuery {
            feature: "prefers-color-scheme".to_string(),
            value: "light".to_string(),
        },
        enabled: true,
    });

    let mut has_dark = false;
    let mut custom_themes: HashSet<String> = HashSet::new();

    for content in sources.values() {
        // prefers-color-scheme: dark
        if content.contains("prefers-color-scheme") && content.contains("dark") {
            has_dark = true;
        }

        // data-theme="..." detection
        let mut offset = 0;
        while let Some(pos) = content[offset..].find("data-theme") {
            let abs = offset + pos;
            let after = &content[abs + 10..];
            if let Some(eq) = after.find('=') {
                let val_start = &after[eq + 1..]
                    .trim_start_matches(|c: char| c == '"' || c == '\'' || c == '{' || c == ' ');
                let val = val_start
                    .split(|c: char| c == '"' || c == '\'' || c == '}' || c == ' ')
                    .next()
                    .unwrap_or("");
                if !val.is_empty() && val != "theme" {
                    custom_themes.insert(val.to_string());
                }
            }
            offset = abs + 10;
        }

        // .dark class (Tailwind pattern)
        if (content.contains("classList") && content.contains("dark"))
            || content.contains("class=\"dark\"")
            || content.contains("'dark'")
        {
            has_dark = true;
        }
    }

    if has_dark {
        themes.push(DiscoveredTheme {
            name: "dark".to_string(),
            detection_method: ThemeDetectionMethod::PrefersColorScheme,
            trigger: ThemeTrigger::MediaQuery {
                feature: "prefers-color-scheme".to_string(),
                value: "dark".to_string(),
            },
            enabled: true,
        });
    }

    for theme in custom_themes {
        themes.push(DiscoveredTheme {
            name: theme.clone(),
            detection_method: ThemeDetectionMethod::DataAttribute("data-theme".to_string()),
            trigger: ThemeTrigger::SetAttribute {
                element: "html".to_string(),
                attr: "data-theme".to_string(),
                value: theme,
            },
            enabled: true,
        });
    }

    themes
}

// ═══════════════════════════════════════════════════════════════════════════
//  Plan Builder
// ═══════════════════════════════════════════════════════════════════════════

/// Build a complete visual test plan by combining routes, states, themes, viewports, and browsers.
pub fn build_visual_test_plan(
    project_root: &Path,
    sources: &HashMap<String, String>,
    viewports: Vec<Viewport>,
    browsers: Vec<BrowserKind>,
    figma_variants: &HashMap<String, HashMap<String, Vec<String>>>,
    mappings: &[DesignMapping],
) -> VisualTestPlan {
    let mut pages = scan_routes(project_root, sources);
    let themes = detect_themes(project_root, sources);

    let viewports = if viewports.is_empty() {
        vec![
            Viewport {
                name: "Desktop".into(),
                width: 1440,
                height: 900,
                device_scale_factor: 1.0,
            },
            Viewport {
                name: "Tablet".into(),
                width: 768,
                height: 1024,
                device_scale_factor: 2.0,
            },
            Viewport {
                name: "Mobile".into(),
                width: 375,
                height: 812,
                device_scale_factor: 3.0,
            },
        ]
    } else {
        viewports
    };

    let browsers = if browsers.is_empty() {
        vec![BrowserKind::Chromium]
    } else {
        browsers
    };

    // Enrich pages with state detection
    for page in &mut pages {
        if let Some(file) = &page.component_file {
            if let Some(source) = sources.get(file.as_str()) {
                let states = detect_states(source);
                // Each page gets page-level states
                page.elements.push(DiscoveredElement {
                    selector: "body".to_string(),
                    component_name: page.component_name.clone(),
                    states,
                    figma_node_id: None,
                    enabled: true,
                });
            }
        }

        // Add Figma variants if available
        if let Some(variants) = figma_variants.get(page.route.as_str()) {
            let figma_states = detect_figma_variant_states(variants);
            if let Some(elem) = page.elements.first_mut() {
                elem.states.extend(figma_states);
            }
        }
    }

    // Calculate Figma coverage
    let total_elements: usize = pages.iter().flat_map(|p| &p.elements).count();
    let figma_elements: usize = pages
        .iter()
        .flat_map(|p| &p.elements)
        .filter(|e| e.figma_node_id.is_some())
        .count();
    let figma_coverage = if total_elements > 0 {
        figma_elements as f64 / total_elements as f64
    } else {
        0.0
    };

    // Calculate total combinations
    let total_states: usize = pages
        .iter()
        .filter(|p| p.enabled)
        .flat_map(|p| &p.elements)
        .filter(|e| e.enabled)
        .flat_map(|e| &e.states)
        .filter(|s| s.enabled)
        .count();
    let enabled_themes = themes.iter().filter(|t| t.enabled).count().max(1);
    let total_combinations = total_states * enabled_themes * viewports.len() * browsers.len();

    VisualTestPlan {
        pages,
        themes,
        viewports,
        browsers,
        total_combinations,
        figma_coverage,
    }
}

/// Merge user customizations (enabled/disabled) into a new scan.
pub fn merge_plan_customizations(new_plan: &mut VisualTestPlan, saved: &VisualTestPlan) {
    for page in &mut new_plan.pages {
        if let Some(saved_page) = saved.pages.iter().find(|p| p.route == page.route) {
            page.enabled = saved_page.enabled;
            for elem in &mut page.elements {
                if let Some(saved_elem) = saved_page
                    .elements
                    .iter()
                    .find(|e| e.selector == elem.selector)
                {
                    elem.enabled = saved_elem.enabled;
                    for state in &mut elem.states {
                        if let Some(saved_state) =
                            saved_elem.states.iter().find(|s| s.name == state.name)
                        {
                            state.enabled = saved_state.enabled;
                        }
                    }
                }
            }
        }
    }
    for theme in &mut new_plan.themes {
        if let Some(saved_theme) = saved.themes.iter().find(|t| t.name == theme.name) {
            theme.enabled = saved_theme.enabled;
        }
    }
}

// ═══════════════════════════════════════════════════════════════════════════
//  Persistence
// ═══════════════════════════════════════════════════════════════════════════

const PLAN_FILE: &str = ".wrkr/visual/test_plan.json";

pub fn load_plan(project_root: &Path) -> Option<VisualTestPlan> {
    let path = project_root.join(PLAN_FILE);
    std::fs::read_to_string(&path)
        .ok()
        .and_then(|d| serde_json::from_str(&d).ok())
}

pub fn save_plan(project_root: &Path, plan: &VisualTestPlan) {
    let path = project_root.join(PLAN_FILE);
    if let Some(parent) = path.parent() {
        let _ = std::fs::create_dir_all(parent);
    }
    if let Ok(data) = serde_json::to_string_pretty(plan) {
        let _ = std::fs::write(&path, data);
    }
}
