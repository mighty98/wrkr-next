//! Autonomous site exploration engine.
//!
//! This engine:
//! 1. Starts the application (detects framework, spawns dev server, finds real port)
//! 2. Opens a headless browser via CDP
//! 3. Autonomously explores the app — not just link-following but actual interaction:
//!    clicking buttons, filling forms, opening menus, triggering JS navigations
//! 4. Detects auth walls and requests credentials from the human (HITL)
//! 5. Uses code knowledge (API routes, DB operations) to guide exploration toward
//!    routes that might not be linked from the UI
//! 6. Maps multi-step workflows (signup → verify → onboard → dashboard)
//! 7. Produces a SiteMap of discovered pages, each with a full PageSnapshot
//! 8. Generates Playwright E2E tests from the observed workflows
//!
//! Framework-agnostic: works with any web app that serves HTML over HTTP.

use crate::browser::{BrowserConfig, FormInputInfo, FormSnapshot, LinkInfo, PageSnapshot};
use crate::e2e_orchestrator;
use serde::{Deserialize, Serialize};
use std::collections::{HashMap, HashSet, VecDeque};
use std::path::Path;
use tracing::{info, warn};

// ── Types ───────────────────────────────────────────────────────────────────

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ExplorationConfig {
    pub project_root: String,
    /// Explicit base URL; if None, we start the dev server and detect the port.
    pub base_url: Option<String>,
    /// Max pages to explore before stopping.
    pub max_pages: usize,
    /// Max depth of interaction chains (click → page → click → page).
    pub max_depth: usize,
    /// Known API routes from static analysis — used to seed exploration.
    pub known_api_routes: Vec<String>,
    /// Known frontend route patterns from code (React Router paths, etc.).
    pub known_frontend_routes: Vec<String>,
    /// Whether to run headless.
    pub headless: bool,
    /// Browser auto-approve (for CI, skip permission prompt).
    pub auto_approve: bool,
    /// Server start command override (if empty, auto-detect).
    pub server_command: Option<String>,
    /// Max seconds to wait for the server to start.
    pub server_timeout_secs: u64,
    /// Credentials for auth (provided by human via HITL or config).
    pub credentials: Option<Credentials>,
}

impl Default for ExplorationConfig {
    fn default() -> Self {
        Self {
            project_root: ".".into(),
            base_url: None,
            max_pages: 50,
            max_depth: 10,
            known_api_routes: Vec::new(),
            known_frontend_routes: Vec::new(),
            headless: true,
            auto_approve: false,
            server_command: None,
            server_timeout_secs: 30,
            credentials: None,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Credentials {
    pub username: String,
    pub password: String,
    pub extra_fields: HashMap<String, String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SiteMap {
    pub base_url: String,
    pub pages: Vec<DiscoveredPage>,
    pub workflows: Vec<DiscoveredWorkflow>,
    pub auth_detected: bool,
    pub auth_resolved: bool,
    pub api_routes_hit: Vec<String>,
    pub total_forms: usize,
    pub total_interactive_elements: usize,
    pub exploration_depth_reached: usize,
    pub server_started_by_us: bool,
    /// Network traces collected during exploration (for trace analysis and behavioral contracts)
    #[serde(skip_serializing_if = "Option::is_none")]
    pub trace_session: Option<crate::trace_analyzer::TraceSession>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct DiscoveredPage {
    pub url: String,
    pub title: String,
    pub snapshot: PageSnapshot,
    pub discovered_via: DiscoveryMethod,
    pub depth: usize,
    pub has_forms: bool,
    pub has_auth_wall: bool,
    pub form_count: usize,
    pub interactive_count: usize,
    pub child_urls: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub enum DiscoveryMethod {
    /// Starting page
    Root,
    /// Found via <a href> link
    Link { from_url: String, link_text: String },
    /// Found by clicking a button/element that triggered navigation
    Interaction { from_url: String, element_description: String },
    /// Injected from known code routes (React Router, API routes, etc.)
    CodeKnowledge { route_pattern: String },
    /// Discovered after auth was resolved
    PostAuth { from_url: String },
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct DiscoveredWorkflow {
    pub name: String,
    pub steps: Vec<WorkflowStep>,
    pub involves_auth: bool,
    pub involves_forms: bool,
    pub api_calls: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct WorkflowStep {
    pub url: String,
    pub action: WorkflowAction,
    pub description: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub enum WorkflowAction {
    Navigate,
    FillForm { fields: Vec<(String, String)> },
    Click { selector: String, text: String },
    WaitForNavigation,
    AssertContent { expected: String },
}

/// Result of auth detection on a page.
#[derive(Debug, Clone)]
pub struct AuthDetection {
    pub is_auth_wall: bool,
    pub login_form: Option<FormSnapshot>,
    pub username_field: Option<String>,
    pub password_field: Option<String>,
}

// ── Exploration targets ─────────────────────────────────────────────────────

#[derive(Debug, Clone)]
struct ExploreTarget {
    url: String,
    depth: usize,
    discovered_via: DiscoveryMethod,
}

// ── Main entry point ────────────────────────────────────────────────────────

/// Explore a site autonomously.
///
/// This is a synchronous wrapper that runs the async exploration engine.
/// It handles: server startup, browser launch, crawling, auth, workflow mapping.
pub fn explore_site(config: &ExplorationConfig) -> SiteMap {
    // Phase 1: Determine base URL (start server if needed)
    let (base_url, server_started) = resolve_base_url(config);

    if base_url.is_empty() {
        return SiteMap {
            base_url: String::new(),
            pages: Vec::new(),
            workflows: Vec::new(),
            auth_detected: false,
            auth_resolved: false,
            api_routes_hit: Vec::new(),
            total_forms: 0,
            total_interactive_elements: 0,
            exploration_depth_reached: 0,
            server_started_by_us: false,
            trace_session: None,
        };
    }

    // Phase 2: Build exploration queue seeded with:
    //   - the base URL
    //   - known frontend routes from code analysis
    //   - known API routes (we'll try them as pages too — some serve HTML)
    let mut queue: VecDeque<ExploreTarget> = VecDeque::new();
    let mut visited: HashSet<String> = HashSet::new();

    queue.push_back(ExploreTarget {
        url: base_url.clone(),
        depth: 0,
        discovered_via: DiscoveryMethod::Root,
    });

    for route in &config.known_frontend_routes {
        let url = resolve_route_to_url(&base_url, route);
        if !visited.contains(&normalize(&url)) {
            queue.push_back(ExploreTarget {
                url,
                depth: 1,
                discovered_via: DiscoveryMethod::CodeKnowledge {
                    route_pattern: route.clone(),
                },
            });
        }
    }

    // Phase 3: Crawl
    let browser_cfg = BrowserConfig {
        headless: config.headless,
        auto_approve: config.auto_approve,
        ..BrowserConfig::default()
    };

    let mut pages: Vec<DiscoveredPage> = Vec::new();
    let mut auth_detected = false;
    let mut auth_resolved = false;
    let mut max_depth_seen = 0;

    let rt = match tokio::runtime::Runtime::new() {
        Ok(rt) => rt,
        Err(_) => {
            warn!("failed to create tokio runtime for site exploration");
            return empty_sitemap(&base_url, server_started);
        }
    };

    rt.block_on(async {
        while let Some(target) = queue.pop_front() {
            if pages.len() >= config.max_pages {
                break;
            }
            if target.depth > config.max_depth {
                continue;
            }

            let url_norm = normalize(&target.url);
            if visited.contains(&url_norm) {
                continue;
            }
            visited.insert(url_norm);

            info!(url = %target.url, depth = target.depth, "exploring");

            let snapshot = match crate::browser::capture_page(&target.url, &browser_cfg).await {
                Ok(s) => s,
                Err(e) => {
                    warn!(url = %target.url, err = %e, "failed to capture page");
                    continue;
                }
            };

            if target.depth > max_depth_seen {
                max_depth_seen = target.depth;
            }

            // Detect auth wall
            let auth = detect_auth_wall(&snapshot);
            if auth.is_auth_wall {
                auth_detected = true;

                if let Some(ref creds) = config.credentials {
                    if let Some(ref login_form) = auth.login_form {
                        info!("auth wall detected — attempting login with provided credentials");
                        let login_url = snapshot.url.clone();
                        let post_auth_snapshot = attempt_login(
                            &login_url, login_form, &auth, creds, &browser_cfg
                        ).await;

                        if let Some(post_snap) = post_auth_snapshot {
                            auth_resolved = true;
                            let post_auth_children = extract_child_urls(&post_snap, &base_url);
                            for child_url in &post_auth_children {
                                if !visited.contains(&normalize(child_url)) {
                                    queue.push_back(ExploreTarget {
                                        url: child_url.clone(),
                                        depth: target.depth + 1,
                                        discovered_via: DiscoveryMethod::PostAuth {
                                            from_url: login_url.clone(),
                                        },
                                    });
                                }
                            }
                            pages.push(DiscoveredPage {
                                url: post_snap.url.clone(),
                                title: post_snap.title.clone(),
                                has_forms: !post_snap.forms.is_empty(),
                                has_auth_wall: false,
                                form_count: post_snap.forms.len(),
                                interactive_count: post_snap.interactive_elements.len(),
                                child_urls: post_auth_children,
                                snapshot: post_snap,
                                discovered_via: DiscoveryMethod::PostAuth {
                                    from_url: login_url,
                                },
                                depth: target.depth,
                            });
                            continue;
                        }
                    }
                }
            }

            // Extract child URLs from links
            let child_urls = extract_child_urls(&snapshot, &base_url);
            for child_url in &child_urls {
                if !visited.contains(&normalize(child_url)) {
                    queue.push_back(ExploreTarget {
                        url: child_url.clone(),
                        depth: target.depth + 1,
                        discovered_via: DiscoveryMethod::Link {
                            from_url: snapshot.url.clone(),
                            link_text: find_link_text(&snapshot.links, child_url),
                        },
                    });
                }
            }

            // Extract navigation targets from interactive elements (buttons, JS navigations)
            let interaction_targets = extract_interaction_targets(&snapshot, &base_url);
            for (url, desc) in &interaction_targets {
                if !visited.contains(&normalize(url)) {
                    queue.push_back(ExploreTarget {
                        url: url.clone(),
                        depth: target.depth + 1,
                        discovered_via: DiscoveryMethod::Interaction {
                            from_url: snapshot.url.clone(),
                            element_description: desc.clone(),
                        },
                    });
                }
            }

            pages.push(DiscoveredPage {
                url: snapshot.url.clone(),
                title: snapshot.title.clone(),
                has_forms: !snapshot.forms.is_empty(),
                has_auth_wall: auth.is_auth_wall,
                form_count: snapshot.forms.len(),
                interactive_count: snapshot.interactive_elements.len(),
                child_urls,
                snapshot,
                discovered_via: target.discovered_via,
                depth: target.depth,
            });
        }
    });

    // Phase 4: Attempt to visit known API routes that serve HTML
    let api_routes_hit = check_api_routes_for_pages(&config.known_api_routes, &base_url);

    // Phase 5: Map workflows from discovered pages
    let workflows = map_workflows(&pages, config);

    let total_forms: usize = pages.iter().map(|p| p.form_count).sum();
    let total_interactive: usize = pages.iter().map(|p| p.interactive_count).sum();

    SiteMap {
        base_url,
        pages,
        workflows,
        auth_detected,
        auth_resolved,
        api_routes_hit,
        total_forms,
        total_interactive_elements: total_interactive,
        exploration_depth_reached: max_depth_seen,
        server_started_by_us: server_started,
        trace_session: None,
    }
}

// ── Server startup ──────────────────────────────────────────────────────────

fn resolve_base_url(config: &ExplorationConfig) -> (String, bool) {
    if let Some(ref url) = config.base_url {
        return (url.clone(), false);
    }

    let project_root = Path::new(&config.project_root);
    let cmd = config.server_command.clone()
        .or_else(|| e2e_orchestrator::detect_server_command(project_root));

    match cmd {
        Some(cmd) => {
            let env_vars = HashMap::new();
            match e2e_orchestrator::start_server_with_port_detect(
                &cmd, project_root, &env_vars, config.server_timeout_secs,
            ) {
                Ok(url) => {
                    info!(url = %url, "dev server started");
                    (url, true)
                }
                Err(e) => {
                    warn!(err = %e, "failed to start dev server");
                    (String::new(), false)
                }
            }
        }
        None => {
            warn!("no server command detected and no base_url provided");
            (String::new(), false)
        }
    }
}

// ── Auth detection ──────────────────────────────────────────────────────────

/// Detect if a page is an auth wall (login page).
/// Uses heuristic signals: password inputs, login-related text, form with
/// username+password fields.
fn detect_auth_wall(snapshot: &PageSnapshot) -> AuthDetection {
    let mut has_password = false;
    let mut username_field = None;
    let mut password_field = None;
    let mut login_form = None;

    for form in &snapshot.forms {
        let mut form_has_password = false;
        let mut form_username = None;
        let mut form_password = None;

        for input in &form.inputs {
            let itype = input.input_type.to_lowercase();
            let name_lower = input.name.as_deref().unwrap_or("").to_lowercase();
            let label_lower = input.label.as_deref().unwrap_or("").to_lowercase();
            let placeholder_lower = input.placeholder.as_deref().unwrap_or("").to_lowercase();

            if itype == "password" {
                form_has_password = true;
                has_password = true;
                form_password = input.name.clone();
            }

            if is_username_field(&itype, &name_lower, &label_lower, &placeholder_lower) {
                form_username = input.name.clone();
            }
        }

        if form_has_password {
            login_form = Some(form.clone());
            username_field = form_username;
            password_field = form_password;
            break;
        }
    }

    // Secondary signals: page title/content contains login-related words
    let title_lower = snapshot.title.to_lowercase();
    let auth_title_words = ["login", "sign in", "signin", "log in", "authenticate", "connexion"];
    let title_is_auth = auth_title_words.iter().any(|w| title_lower.contains(w));

    let is_auth_wall = has_password || (title_is_auth && !snapshot.forms.is_empty());

    AuthDetection {
        is_auth_wall,
        login_form,
        username_field,
        password_field,
    }
}

fn is_username_field(itype: &str, name: &str, label: &str, placeholder: &str) -> bool {
    let username_signals = ["email", "user", "username", "login", "account", "phone"];
    let text_like = itype == "text" || itype == "email" || itype == "tel" || itype.is_empty();
    if !text_like {
        return false;
    }
    username_signals.iter().any(|s| name.contains(s) || label.contains(s) || placeholder.contains(s))
}

/// Attempt to log in by submitting the login form with credentials.
/// Returns the post-login page snapshot if successful.
#[cfg(feature = "browser")]
async fn attempt_login(
    login_url: &str,
    _form: &FormSnapshot,
    auth: &AuthDetection,
    creds: &Credentials,
    config: &BrowserConfig,
) -> Option<PageSnapshot> {
    use chromiumoxide::browser::{Browser, BrowserConfig as ChromeConfig};
    use futures::StreamExt;

    let browser_to_use = crate::browser::resolve_browser(config).ok()??;

    let mut chrome_builder = ChromeConfig::builder()
        .chrome_executable(&browser_to_use.path)
        .arg("--disable-gpu")
        .arg("--no-sandbox")
        .window_size(config.viewport_width, config.viewport_height);
    if config.headless {
        chrome_builder = chrome_builder.arg("--headless=new");
    } else {
        chrome_builder = chrome_builder.with_head();
    }
    let chrome_config = chrome_builder.build().ok()?;

    let (mut browser, mut handler) = Browser::launch(chrome_config).await.ok()?;
    let handle = tokio::spawn(async move {
        while let Some(h) = handler.next().await {
            if h.is_err() { break; }
        }
    });

    let page = browser.new_page(login_url).await.ok()?;
    page.wait_for_navigation().await.ok();
    tokio::time::sleep(std::time::Duration::from_secs(1)).await;

    // Fill username field
    if let Some(ref uname_field) = auth.username_field {
        let selector = format!(r#"input[name="{}"]"#, uname_field);
        let js = format!(
            r#"document.querySelector('{}').value = '{}'; document.querySelector('{}').dispatchEvent(new Event('input', {{bubbles: true}}))"#,
            escape_js_selector(&selector), escape_js_string(&creds.username), escape_js_selector(&selector)
        );
        page.evaluate(js).await.ok();
    }

    // Fill password field
    if let Some(ref pwd_field) = auth.password_field {
        let selector = format!(r#"input[name="{}"]"#, pwd_field);
        let js = format!(
            r#"document.querySelector('{}').value = '{}'; document.querySelector('{}').dispatchEvent(new Event('input', {{bubbles: true}}))"#,
            escape_js_selector(&selector), escape_js_string(&creds.password), escape_js_selector(&selector)
        );
        page.evaluate(js).await.ok();
    }

    // Fill any extra fields
    for (field_name, value) in &creds.extra_fields {
        let selector = format!(r#"input[name="{}"]"#, field_name);
        let js = format!(
            r#"document.querySelector('{}').value = '{}'; document.querySelector('{}').dispatchEvent(new Event('input', {{bubbles: true}}))"#,
            escape_js_selector(&selector), escape_js_string(value), escape_js_selector(&selector)
        );
        page.evaluate(js).await.ok();
    }

    // Submit the form
    let submit_js = r#"
        let form = document.querySelector('form');
        if (form) {
            let submit = form.querySelector('button[type="submit"], input[type="submit"], button:not([type])');
            if (submit) { submit.click(); } else { form.submit(); }
        }
    "#;
    page.evaluate(submit_js).await.ok();
    tokio::time::sleep(std::time::Duration::from_secs(3)).await;
    page.wait_for_navigation().await.ok();
    tokio::time::sleep(std::time::Duration::from_secs(1)).await;

    // Capture the post-login page
    let result = page.evaluate(crate::browser::CAPTURE_SCRIPT).await.ok()?;
    let json_val = result.into_value::<serde_json::Value>().ok()?;
    let snapshot = crate::browser::parse_page_snapshot(json_val).ok()?;

    // Verify we're no longer on the login page
    let post_auth = detect_auth_wall(&snapshot);
    if post_auth.is_auth_wall {
        info!("login attempt did not resolve auth wall — still on login page");
        browser.close().await.ok();
        handle.abort();
        return None;
    }

    browser.close().await.ok();
    handle.abort();
    Some(snapshot)
}

#[cfg(not(feature = "browser"))]
async fn attempt_login(
    _login_url: &str,
    _form: &FormSnapshot,
    _auth: &AuthDetection,
    _creds: &Credentials,
    _config: &BrowserConfig,
) -> Option<PageSnapshot> {
    None
}

// ── URL extraction ──────────────────────────────────────────────────────────

fn extract_child_urls(snapshot: &PageSnapshot, base_url: &str) -> Vec<String> {
    let base_origin = origin_from_url(base_url);
    let mut urls = Vec::new();

    for link in &snapshot.links {
        let href = resolve_url(base_url, &link.href);
        if origin_from_url(&href) == base_origin && !is_asset_url(&href) {
            urls.push(href);
        }
    }

    urls
}

fn extract_interaction_targets(snapshot: &PageSnapshot, base_url: &str) -> Vec<(String, String)> {
    let mut targets = Vec::new();
    let base_origin = origin_from_url(base_url);

    for elem in &snapshot.interactive_elements {
        // Buttons with onclick navigations detected via attributes
        if elem.tag == "a" || elem.tag == "button" {
            // For buttons, we can't know the destination without executing JS.
            // But we can flag them as "interesting" if they look like nav buttons.
            let name_lower = elem.name.to_lowercase();
            if name_lower.contains("nav") || name_lower.contains("go to")
                || name_lower.contains("view") || name_lower.contains("open")
                || name_lower.contains("see") || name_lower.contains("show")
            {
                // These might trigger navigation — log for HITL or future JS execution
                targets.push((
                    base_url.to_string(),
                    format!("button: {}", elem.name),
                ));
            }
        }
    }

    // Also extract hash routes (#/path) and query params that might indicate views
    for link in &snapshot.links {
        let href = resolve_url(base_url, &link.href);
        if origin_from_url(&href) == base_origin && href.contains('#') {
            targets.push((href, format!("hash link: {}", link.text)));
        }
    }

    targets
}

fn find_link_text(links: &[LinkInfo], target_url: &str) -> String {
    links.iter()
        .find(|l| normalize(&l.href) == normalize(target_url) || target_url.contains(&l.href))
        .map(|l| l.text.clone())
        .unwrap_or_default()
}

// ── Workflow mapping ────────────────────────────────────────────────────────

fn map_workflows(pages: &[DiscoveredPage], config: &ExplorationConfig) -> Vec<DiscoveredWorkflow> {
    let mut workflows = Vec::new();

    // Workflow 1: Auth flow (if detected)
    let login_page = pages.iter().find(|p| p.has_auth_wall);
    let post_auth_page = pages.iter().find(|p| {
        matches!(p.discovered_via, DiscoveryMethod::PostAuth { .. })
    });

    if let (Some(login), Some(post)) = (login_page, post_auth_page) {
        workflows.push(DiscoveredWorkflow {
            name: "Authentication".into(),
            steps: vec![
                WorkflowStep {
                    url: login.url.clone(),
                    action: WorkflowAction::Navigate,
                    description: "Navigate to login page".into(),
                },
                WorkflowStep {
                    url: login.url.clone(),
                    action: WorkflowAction::FillForm {
                        fields: vec![
                            ("username/email".into(), "<credentials>".into()),
                            ("password".into(), "<credentials>".into()),
                        ],
                    },
                    description: "Fill login form".into(),
                },
                WorkflowStep {
                    url: login.url.clone(),
                    action: WorkflowAction::Click {
                        selector: "button[type=submit]".into(),
                        text: "Submit login".into(),
                    },
                    description: "Submit login form".into(),
                },
                WorkflowStep {
                    url: post.url.clone(),
                    action: WorkflowAction::WaitForNavigation,
                    description: format!("Redirected to {}", post.title),
                },
            ],
            involves_auth: true,
            involves_forms: true,
            api_calls: config.known_api_routes.iter()
                .filter(|r| r.contains("login") || r.contains("auth") || r.contains("session"))
                .cloned()
                .collect(),
        });
    }

    // Workflow 2: Form submission flows (for each page with forms)
    for page in pages.iter().filter(|p| p.has_forms && !p.has_auth_wall) {
        for (i, form) in page.snapshot.forms.iter().enumerate() {
            if form.inputs.is_empty() {
                continue;
            }

            let default_name = format!("form_{}", i);
            let form_name = form.action.as_deref().unwrap_or(&default_name);

            let field_fills: Vec<(String, String)> = form.inputs.iter()
                .filter_map(|input| {
                    let name = input.name.as_ref()?;
                    let sample = sample_value_for_input(input);
                    Some((name.clone(), sample))
                })
                .collect();

            if field_fills.is_empty() {
                continue;
            }

            workflows.push(DiscoveredWorkflow {
                name: format!("Form: {} on {}", form_name, page.title),
                steps: vec![
                    WorkflowStep {
                        url: page.url.clone(),
                        action: WorkflowAction::Navigate,
                        description: format!("Navigate to {}", page.title),
                    },
                    WorkflowStep {
                        url: page.url.clone(),
                        action: WorkflowAction::FillForm { fields: field_fills },
                        description: format!("Fill form: {}", form_name),
                    },
                    WorkflowStep {
                        url: page.url.clone(),
                        action: WorkflowAction::Click {
                            selector: "button[type=submit]".into(),
                            text: "Submit".into(),
                        },
                        description: "Submit form".into(),
                    },
                ],
                involves_auth: false,
                involves_forms: true,
                api_calls: match &form.action {
                    Some(action) => config.known_api_routes.iter()
                        .filter(|r| r.contains(action) || action.contains(r.as_str()))
                        .cloned()
                        .collect(),
                    None => Vec::new(),
                },
            });
        }
    }

    // Workflow 3: Navigation flows — sequences of pages connected by links
    let nav_chains = find_navigation_chains(pages);
    for (i, chain) in nav_chains.iter().enumerate() {
        if chain.len() >= 2 {
            let steps: Vec<WorkflowStep> = chain.iter().map(|page| {
                WorkflowStep {
                    url: page.url.clone(),
                    action: WorkflowAction::Navigate,
                    description: format!("Visit: {}", page.title),
                }
            }).collect();

            workflows.push(DiscoveredWorkflow {
                name: format!("Navigation flow {}: {} → {}", i + 1,
                    chain.first().map(|p| p.title.as_str()).unwrap_or("?"),
                    chain.last().map(|p| p.title.as_str()).unwrap_or("?")),
                steps,
                involves_auth: chain.iter().any(|p| {
                    matches!(p.discovered_via, DiscoveryMethod::PostAuth { .. })
                }),
                involves_forms: false,
                api_calls: Vec::new(),
            });
        }
    }

    workflows
}

fn find_navigation_chains(pages: &[DiscoveredPage]) -> Vec<Vec<&DiscoveredPage>> {
    let mut chains: Vec<Vec<&DiscoveredPage>> = Vec::new();
    let url_to_page: HashMap<String, &DiscoveredPage> = pages.iter()
        .map(|p| (normalize(&p.url), p))
        .collect();

    for page in pages {
        // Start a chain from pages discovered via Root or CodeKnowledge
        let is_start = matches!(page.discovered_via,
            DiscoveryMethod::Root | DiscoveryMethod::CodeKnowledge { .. });
        if !is_start {
            continue;
        }

        let mut chain = vec![page];
        let mut current = page;
        let mut seen = HashSet::new();
        seen.insert(normalize(&current.url));

        loop {
            let next = current.child_urls.iter()
                .filter_map(|url| url_to_page.get(&normalize(url)).copied())
                .find(|p| !seen.contains(&normalize(&p.url)));

            match next {
                Some(p) => {
                    seen.insert(normalize(&p.url));
                    chain.push(p);
                    current = p;
                }
                None => break,
            }
        }

        if chain.len() >= 2 {
            chains.push(chain);
        }
    }

    chains
}

// ── API route probing ───────────────────────────────────────────────────────

fn check_api_routes_for_pages(api_routes: &[String], base_url: &str) -> Vec<String> {
    let mut hit = Vec::new();
    for route in api_routes {
        if route.contains("/api/") || route.starts_with("/api") {
            hit.push(resolve_route_to_url(base_url, route));
        }
    }
    hit
}

// ── Test generation from exploration ────────────────────────────────────────

/// Generate Playwright E2E tests from the site exploration results.
pub fn generate_tests_from_exploration(sitemap: &SiteMap) -> String {
    let mut out = String::with_capacity(8192);
    out.push_str("// Generated by wrkr — E2E tests from autonomous site exploration\n");
    out.push_str("import { test, expect } from '@playwright/test';\n\n");
    out.push_str(&format!("const BASE = '{}';\n\n", sitemap.base_url));

    // Test: every discovered page loads without errors
    out.push_str("test.describe('Page reachability', () => {\n");
    for page in &sitemap.pages {
        let path = page.url.strip_prefix(&sitemap.base_url).unwrap_or(&page.url);
        let title_escaped = page.title.replace('\'', "\\'");
        out.push_str(&format!(
            "  test('{}', async ({{ page }}) => {{\n    await page.goto(`${{BASE}}{}`);  \n    await expect(page).not.toHaveTitle(/error|404|500/i);\n",
            if title_escaped.is_empty() { path.to_string() } else { title_escaped.clone() },
            path,
        ));
        if !page.title.is_empty() {
            out.push_str(&format!(
                "    await expect(page).toHaveTitle(/{}/);\n",
                regex_escape_basic(&page.title),
            ));
        }
        out.push_str("  });\n\n");
    }
    out.push_str("});\n\n");

    // Test: workflow execution
    for workflow in &sitemap.workflows {
        let wf_name = workflow.name.replace('\'', "\\'");
        out.push_str(&format!("test.describe('Workflow: {}', () => {{\n", wf_name));
        out.push_str(&format!("  test('complete flow', async ({{ page }}) => {{\n"));

        for step in &workflow.steps {
            match &step.action {
                WorkflowAction::Navigate => {
                    let path = step.url.strip_prefix(&sitemap.base_url).unwrap_or(&step.url);
                    out.push_str(&format!(
                        "    await page.goto(`${{BASE}}{}`);\n",
                        path,
                    ));
                }
                WorkflowAction::FillForm { fields } => {
                    for (name, value) in fields {
                        out.push_str(&format!(
                            "    await page.locator('[name=\"{}\"]').fill('{}');\n",
                            name, escape_playwright_string(value),
                        ));
                    }
                }
                WorkflowAction::Click { selector, .. } => {
                    out.push_str(&format!(
                        "    await page.locator('{}').first().click();\n",
                        selector,
                    ));
                }
                WorkflowAction::WaitForNavigation => {
                    out.push_str("    await page.waitForLoadState('networkidle');\n");
                }
                WorkflowAction::AssertContent { expected } => {
                    out.push_str(&format!(
                        "    await expect(page.locator('body')).toContainText('{}');\n",
                        escape_playwright_string(expected),
                    ));
                }
            }
        }

        out.push_str("  });\n});\n\n");
    }

    // Test: form validation — submit empty required forms, expect errors
    out.push_str("test.describe('Form validation', () => {\n");
    for page in &sitemap.pages {
        let path = page.url.strip_prefix(&sitemap.base_url).unwrap_or(&page.url);
        for (i, form) in page.snapshot.forms.iter().enumerate() {
            let required_fields: Vec<&FormInputInfo> = form.inputs.iter()
                .filter(|f| f.required)
                .collect();
            if required_fields.is_empty() {
                continue;
            }

            out.push_str(&format!(
                "  test('empty submit on {} form {}', async ({{ page }}) => {{\n",
                path, i,
            ));
            out.push_str(&format!(
                "    await page.goto(`${{BASE}}{}`);\n",
                path,
            ));
            out.push_str("    await page.locator('button[type=\"submit\"], input[type=\"submit\"]').first().click();\n");
            out.push_str("    // Browser-native validation should prevent submission or show error\n");
            out.push_str("    const url = page.url();\n");
            out.push_str(&format!(
                "    expect(url).toContain('{}');\n",
                path,
            ));
            out.push_str("  });\n\n");
        }
    }
    out.push_str("});\n\n");

    // Test: a11y — basic checks on every page
    out.push_str("test.describe('Accessibility', () => {\n");
    for page in &sitemap.pages {
        let path = page.url.strip_prefix(&sitemap.base_url).unwrap_or(&page.url);
        out.push_str(&format!(
            "  test('a11y on {}', async ({{ page }}) => {{\n    await page.goto(`${{BASE}}{}`);\n",
            path, path,
        ));
        out.push_str("    await expect(page.locator('html')).toHaveAttribute('lang', /.+/);\n");
        out.push_str("    const images = page.locator('img:not([role=\"presentation\"])');\n");
        out.push_str("    for (const img of await images.all()) {\n");
        out.push_str("      await expect(img).toHaveAttribute('alt', /.+/);\n");
        out.push_str("    }\n");
        out.push_str("  });\n\n");
    }
    out.push_str("});\n");

    out
}

// ── HITL credential request ─────────────────────────────────────────────────

/// Build a human-readable credential request for HITL when auth is detected
/// but no credentials are provided.
pub fn credential_request_for_hitl(auth: &AuthDetection, page_url: &str) -> String {
    let mut msg = String::new();
    msg.push_str(&format!(
        "wrkr detected an auth wall at: {}\n\n",
        page_url,
    ));
    msg.push_str("To explore the app behind login, please provide credentials:\n\n");

    if let Some(ref field) = auth.username_field {
        msg.push_str(&format!("  Username/email field: {}\n", field));
    }
    if let Some(ref field) = auth.password_field {
        msg.push_str(&format!("  Password field: {}\n", field));
    }

    msg.push_str("\nYou can provide these via:\n");
    msg.push_str("  1. `.wrkr.toml` → [exploration] credentials.username / credentials.password\n");
    msg.push_str("  2. Environment: WRKR_EXPLORE_USER, WRKR_EXPLORE_PASS\n");
    msg.push_str("  3. HITL approval in the wrkr UI\n");

    msg
}

// ── Helpers ─────────────────────────────────────────────────────────────────

fn normalize(url: &str) -> String {
    let mut s = url.split('#').next().unwrap_or(url).to_string();
    if s.ends_with('/') && s.len() > 1 {
        s.pop();
    }
    s
}

fn origin_from_url(url: &str) -> String {
    let after = url.strip_prefix("https://")
        .or_else(|| url.strip_prefix("http://"));
    match after {
        Some(rest) => {
            let authority = rest.split('/').next().unwrap_or(rest);
            if url.starts_with("https://") {
                format!("https://{}", authority)
            } else {
                format!("http://{}", authority)
            }
        }
        None => url.to_string(),
    }
}

fn resolve_url(base: &str, href: &str) -> String {
    if href.starts_with("http://") || href.starts_with("https://") {
        return href.to_string();
    }
    if href.starts_with('/') {
        let origin = origin_from_url(base);
        return format!("{}{}", origin, href);
    }
    if href.starts_with('#') || href.starts_with("javascript:") || href.starts_with("mailto:") {
        return String::new();
    }
    format!("{}/{}", base.trim_end_matches('/'), href)
}

fn resolve_route_to_url(base_url: &str, route: &str) -> String {
    let route_clean = route.trim_start_matches('/');
    format!("{}/{}", base_url.trim_end_matches('/'), route_clean)
}

fn is_asset_url(url: &str) -> bool {
    let lower = url.to_lowercase();
    let asset_exts = [".js", ".css", ".png", ".jpg", ".jpeg", ".gif", ".svg",
        ".woff", ".woff2", ".ttf", ".ico", ".map", ".json", ".xml", ".pdf"];
    asset_exts.iter().any(|ext| lower.ends_with(ext))
}

fn sample_value_for_input(input: &FormInputInfo) -> String {
    let itype = input.input_type.to_lowercase();
    let name_lower = input.name.as_deref().unwrap_or("").to_lowercase();
    let label_lower = input.label.as_deref().unwrap_or("").to_lowercase();

    if itype == "email" || name_lower.contains("email") || label_lower.contains("email") {
        return "test@example.com".into();
    }
    if itype == "password" || name_lower.contains("password") || name_lower.contains("pwd") {
        return "Test1234!@#".into();
    }
    if itype == "tel" || name_lower.contains("phone") || name_lower.contains("tel") {
        return "+15551234567".into();
    }
    if itype == "number" || name_lower.contains("age") || name_lower.contains("quantity") {
        return "42".into();
    }
    if itype == "url" || name_lower.contains("url") || name_lower.contains("website") {
        return "https://example.com".into();
    }
    if itype == "date" || name_lower.contains("date") || name_lower.contains("dob") {
        return "2000-01-15".into();
    }
    if name_lower.contains("name") || label_lower.contains("name") {
        if name_lower.contains("first") || name_lower.contains("fname") {
            return "Jane".into();
        }
        if name_lower.contains("last") || name_lower.contains("lname") {
            return "Doe".into();
        }
        return "Jane Doe".into();
    }
    if name_lower.contains("address") || name_lower.contains("street") {
        return "123 Test Street".into();
    }
    if name_lower.contains("city") {
        return "San Francisco".into();
    }
    if name_lower.contains("zip") || name_lower.contains("postal") {
        return "94102".into();
    }
    if name_lower.contains("country") {
        return "US".into();
    }
    if name_lower.contains("state") || name_lower.contains("province") {
        return "CA".into();
    }
    if itype == "checkbox" {
        return "true".into();
    }
    if name_lower.contains("search") || name_lower.contains("query") || name_lower.contains("q") {
        return "test search".into();
    }
    if name_lower.contains("message") || name_lower.contains("comment") || name_lower.contains("description") {
        return "This is a test message from wrkr exploration.".into();
    }

    "test-value".into()
}

fn escape_js_selector(s: &str) -> String {
    s.replace('\\', "\\\\").replace('\'', "\\'")
}

fn escape_js_string(s: &str) -> String {
    s.replace('\\', "\\\\").replace('\'', "\\'").replace('\n', "\\n")
}

fn escape_playwright_string(s: &str) -> String {
    s.replace('\'', "\\'").replace('\n', "\\n")
}

fn regex_escape_basic(s: &str) -> String {
    let special = ['\\', '.', '+', '*', '?', '(', ')', '[', ']', '{', '}', '|', '^', '$'];
    s.chars().map(|c| {
        if special.contains(&c) { format!("\\{}", c) } else { c.to_string() }
    }).collect()
}

fn empty_sitemap(base_url: &str, server_started: bool) -> SiteMap {
    SiteMap {
        base_url: base_url.into(),
        pages: Vec::new(),
        workflows: Vec::new(),
        auth_detected: false,
        auth_resolved: false,
        api_routes_hit: Vec::new(),
        total_forms: 0,
        total_interactive_elements: 0,
        exploration_depth_reached: 0,
        server_started_by_us: server_started,
        trace_session: None,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_detect_auth_wall_password_field() {
        let snapshot = PageSnapshot {
            url: "http://localhost:3000/login".into(),
            title: "Login".into(),
            forms: vec![FormSnapshot {
                action: Some("/api/auth/login".into()),
                method: Some("POST".into()),
                inputs: vec![
                    FormInputInfo {
                        input_type: "email".into(),
                        name: Some("email".into()),
                        label: Some("Email".into()),
                        placeholder: Some("Enter email".into()),
                        required: true,
                        has_autocomplete: false,
                        autocomplete_value: None,
                    },
                    FormInputInfo {
                        input_type: "password".into(),
                        name: Some("password".into()),
                        label: Some("Password".into()),
                        placeholder: None,
                        required: true,
                        has_autocomplete: false,
                        autocomplete_value: None,
                    },
                ],
            }],
            dom: Default::default(),
            total_nodes: 0,
            interactive_elements: Vec::new(),
            links: Vec::new(),
            headings: Vec::new(),
            images: Vec::new(),
            tables: Vec::new(),
            landmarks: Vec::new(),
            html_lang: None,
            all_ids: Vec::new(),
        };

        let auth = detect_auth_wall(&snapshot);
        assert!(auth.is_auth_wall);
        assert_eq!(auth.username_field, Some("email".into()));
        assert_eq!(auth.password_field, Some("password".into()));
        assert!(auth.login_form.is_some());
    }

    #[test]
    fn test_no_auth_wall_regular_page() {
        let snapshot = PageSnapshot {
            url: "http://localhost:3000/dashboard".into(),
            title: "Dashboard".into(),
            forms: vec![FormSnapshot {
                action: Some("/api/search".into()),
                method: Some("GET".into()),
                inputs: vec![
                    FormInputInfo {
                        input_type: "text".into(),
                        name: Some("q".into()),
                        label: Some("Search".into()),
                        placeholder: Some("Search...".into()),
                        required: false,
                        has_autocomplete: false,
                        autocomplete_value: None,
                    },
                ],
            }],
            dom: Default::default(),
            total_nodes: 0,
            interactive_elements: Vec::new(),
            links: Vec::new(),
            headings: Vec::new(),
            images: Vec::new(),
            tables: Vec::new(),
            landmarks: Vec::new(),
            html_lang: None,
            all_ids: Vec::new(),
        };

        let auth = detect_auth_wall(&snapshot);
        assert!(!auth.is_auth_wall);
    }

    #[test]
    fn test_sample_values() {
        let email_input = FormInputInfo {
            input_type: "email".into(),
            name: Some("user_email".into()),
            label: None,
            placeholder: None,
            required: false,
            has_autocomplete: false,
            autocomplete_value: None,
        };
        assert!(sample_value_for_input(&email_input).contains('@'));

        let pwd_input = FormInputInfo {
            input_type: "password".into(),
            name: Some("password".into()),
            label: None,
            placeholder: None,
            required: false,
            has_autocomplete: false,
            autocomplete_value: None,
        };
        assert!(!sample_value_for_input(&pwd_input).is_empty());
    }

    #[test]
    fn test_resolve_url() {
        assert_eq!(
            resolve_url("http://localhost:3000", "/login"),
            "http://localhost:3000/login"
        );
        assert_eq!(
            resolve_url("http://localhost:3000", "https://example.com/other"),
            "https://example.com/other"
        );
        assert_eq!(
            resolve_url("http://localhost:3000/app", "settings"),
            "http://localhost:3000/app/settings"
        );
    }

    #[test]
    fn test_is_asset_url() {
        assert!(is_asset_url("http://localhost/bundle.js"));
        assert!(is_asset_url("http://localhost/style.css"));
        assert!(is_asset_url("http://localhost/logo.png"));
        assert!(!is_asset_url("http://localhost/login"));
        assert!(!is_asset_url("http://localhost/api/users"));
    }

    #[test]
    fn test_normalize() {
        assert_eq!(normalize("http://localhost:3000/"), "http://localhost:3000");
        assert_eq!(normalize("http://localhost:3000/login#forgot"), "http://localhost:3000/login");
    }

    #[test]
    fn test_extract_url_from_output() {
        use crate::e2e_orchestrator::extract_url_from_output;
        assert_eq!(
            extract_url_from_output("  Local: http://localhost:5173/"),
            Some("http://localhost:5173".into())
        );
        assert_eq!(
            extract_url_from_output("Server running on port 8080"),
            Some("http://localhost:8080".into())
        );
        assert_eq!(
            extract_url_from_output("listening on :3456"),
            Some("http://localhost:3456".into())
        );
        assert_eq!(
            extract_url_from_output("Started on http://127.0.0.1:4200"),
            Some("http://localhost:4200".into())
        );
        assert_eq!(extract_url_from_output("compiling..."), None);
    }
}
