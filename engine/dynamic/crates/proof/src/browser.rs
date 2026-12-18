//! Browser bridge — connects to Chrome via CDP to capture the real rendered DOM.
//! Framework-agnostic: works with React, Vue, Angular, Svelte, plain HTML, SSR, anything.
//!
//! Auto-detects available CDP-capable browsers (Chrome, Chromium, Edge, Brave) and
//! prompts for user permission before launching. Supports `--browser-auto-approve` and
//! `WRKR_BROWSER_AUTO_APPROVE=1` for CI.

use anyhow::{Context, Result};
use serde::{Deserialize, Serialize};
use std::collections::{HashMap, HashSet};
use std::io::{self, BufRead, Write};
use std::path::Path;
use std::time::Duration;

/// A detected browser on the system.
#[derive(Debug, Clone)]
pub struct DetectedBrowser {
    pub name: String,
    pub path: std::path::PathBuf,
    pub supports_cdp: bool,
}

/// Preference order for CDP-capable browsers: Chrome > Chromium > Edge > Brave.
fn browser_preference_rank(name: &str) -> u8 {
    match name.to_lowercase().as_str() {
        n if n.contains("chrome") && !n.contains("chromium") => 0,
        n if n.contains("chromium") => 1,
        n if n.contains("edge") => 2,
        n if n.contains("brave") => 3,
        _ => 4,
    }
}

/// Detect available CDP-capable browsers on the system.
/// Returns browsers sorted by preference (Chrome > Chromium > Edge > Brave).
/// Firefox is detected but excluded with supports_cdp=false (no CDP support).
pub fn detect_browsers() -> Vec<DetectedBrowser> {
    let mut browsers = Vec::new();

    #[cfg(target_os = "macos")]
    {
        let mac_paths: &[(&str, &str, bool)] = &[
            (
                "Google Chrome",
                "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
                true,
            ),
            (
                "Chromium",
                "/Applications/Chromium.app/Contents/MacOS/Chromium",
                true,
            ),
            (
                "Microsoft Edge",
                "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
                true,
            ),
            (
                "Brave Browser",
                "/Applications/Brave Browser.app/Contents/MacOS/Brave Browser",
                true,
            ),
            (
                "Firefox",
                "/Applications/Firefox.app/Contents/MacOS/firefox",
                false,
            ),
        ];
        for (name, path, supports_cdp) in mac_paths {
            if Path::new(path).exists() {
                browsers.push(DetectedBrowser {
                    name: (*name).to_string(),
                    path: std::path::PathBuf::from(path),
                    supports_cdp: *supports_cdp,
                });
            }
        }
    }

    #[cfg(target_os = "linux")]
    {
        let linux_commands: &[(&str, &str, bool)] = &[
            ("Google Chrome", "google-chrome", true),
            ("Google Chrome Stable", "google-chrome-stable", true),
            ("Chromium", "chromium-browser", true),
            ("Chromium", "chromium", true),
            ("Microsoft Edge", "microsoft-edge", true),
            ("Brave", "brave-browser", true),
        ];
        for (name, cmd, supports_cdp) in linux_commands {
            if let Some(path) = which_command(cmd) {
                browsers.push(DetectedBrowser {
                    name: (*name).to_string(),
                    path,
                    supports_cdp: *supports_cdp,
                });
            }
        }
    }

    #[cfg(target_os = "windows")]
    {
        let program_files = std::env::var("ProgramFiles")
            .unwrap_or_else(|_| "C:\\Program Files".to_string());
        let program_files_x86 =
            std::env::var("ProgramFiles(x86)").unwrap_or_else(|_| "C:\\Program Files (x86)".to_string());
        let win_paths: Vec<(&str, String)> = vec![
            ("Google Chrome", format!("{}\\Google\\Chrome\\Application\\chrome.exe", program_files)),
            ("Chromium", format!("{}\\Chromium\\Application\\chrome.exe", program_files)),
            ("Microsoft Edge", format!("{}\\Microsoft\\Edge\\Application\\msedge.exe", program_files)),
            ("Brave", format!("{}\\BraveSoftware\\Brave-Browser\\Application\\brave.exe", program_files)),
            ("Google Chrome (x86)", format!("{}\\Google\\Chrome\\Application\\chrome.exe", program_files_x86)),
        ];
        for (name, path) in win_paths {
            if Path::new(&path).exists() {
                browsers.push(DetectedBrowser {
                    name: name.to_string(),
                    path: std::path::PathBuf::from(path),
                    supports_cdp: true,
                });
            }
        }
    }

    // Sort by preference: CDP-capable first, then by browser rank
    browsers.sort_by(|a, b| {
        let a_cdp = if a.supports_cdp { 0 } else { 1 };
        let b_cdp = if b.supports_cdp { 0 } else { 1 };
        a_cdp.cmp(&b_cdp)
            .then_with(|| browser_preference_rank(&a.name).cmp(&browser_preference_rank(&b.name)))
    });

    // Deduplicate by path (keep first occurrence)
    let mut seen = HashSet::new();
    browsers.retain(|b| {
        let key = b.path.canonicalize().unwrap_or_else(|_| b.path.clone());
        seen.insert(key)
    });

    browsers
}

#[cfg(target_os = "linux")]
fn which_command(cmd: &str) -> Option<std::path::PathBuf> {
    std::process::Command::new("which")
        .arg(cmd)
        .output()
        .ok()
        .filter(|o| o.status.success())
        .and_then(|o| {
            let s = String::from_utf8_lossy(&o.stdout);
            let path = s.trim();
            if !path.is_empty() && Path::new(path).exists() {
                Some(std::path::PathBuf::from(path))
            } else {
                None
            }
        })
}

/// Parse a permission response string. Returns true for "y" or "yes" (case-insensitive).
#[inline]
pub fn parse_permission_response(input: &str) -> bool {
    let trimmed = input.trim().to_lowercase();
    trimmed == "y" || trimmed == "yes"
}

/// Ask user for permission to launch the browser. Returns true if approved.
/// If `auto_approve` is true (from --browser-auto-approve or WRKR_BROWSER_AUTO_APPROVE=1), returns true without prompting.
pub fn ask_browser_permission(browser: &DetectedBrowser, auto_approve: bool) -> bool {
    if auto_approve {
        return true;
    }
    eprintln!(
        "wrkr wants to launch {} for accessibility/UI testing. Allow? [y/N]",
        browser.name
    );
    let stdin = io::stdin();
    let mut stdout = io::stdout();
    let _ = stdout.flush();
    let mut line = String::new();
    if stdin.lock().read_line(&mut line).is_err() {
        return false;
    }
    parse_permission_response(&line)
}

/// A rendered DOM node with real computed styles and accessibility info.
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct RenderedNode {
    pub node_id: i64,
    pub tag: String,
    pub text_content: String,
    pub attributes: HashMap<String, String>,
    pub children: Vec<RenderedNode>,
    pub computed_styles: ComputedStyles,
    pub accessibility: A11yInfo,
    pub is_visible: bool,
    pub bounding_box: Option<BoundingBox>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct ComputedStyles {
    pub color: String,
    pub background_color: String,
    pub font_size: f32,
    pub font_weight: f32,
    pub display: String,
    pub visibility: String,
    pub opacity: f32,
    pub position: String,
    pub cursor: String,
    #[serde(default)]
    pub font_family: String,
    #[serde(default)]
    pub line_height: String,
    #[serde(default)]
    pub letter_spacing: String,
    #[serde(default)]
    pub border_radius: String,
    #[serde(default)]
    pub border_top_left_radius: String,
    #[serde(default)]
    pub border_top_right_radius: String,
    #[serde(default)]
    pub border_bottom_right_radius: String,
    #[serde(default)]
    pub border_bottom_left_radius: String,
    #[serde(default)]
    pub padding: String,
    #[serde(default)]
    pub padding_top: String,
    #[serde(default)]
    pub padding_right: String,
    #[serde(default)]
    pub padding_bottom: String,
    #[serde(default)]
    pub padding_left: String,
    #[serde(default)]
    pub margin: String,
    #[serde(default)]
    pub margin_bottom: String,
    #[serde(default)]
    pub gap: String,
    #[serde(default)]
    pub flex_direction: String,
    #[serde(default)]
    pub align_items: String,
    #[serde(default)]
    pub justify_content: String,
    #[serde(default)]
    pub flex_wrap: String,
    #[serde(default)]
    pub flex_grow: String,
    #[serde(default)]
    pub flex_shrink: String,
    #[serde(default)]
    pub flex_basis: String,
    #[serde(default)]
    pub align_self: String,
    #[serde(default)]
    pub box_shadow: String,
    #[serde(default)]
    pub border: String,
    #[serde(default)]
    pub border_top_width: String,
    #[serde(default)]
    pub border_right_width: String,
    #[serde(default)]
    pub border_bottom_width: String,
    #[serde(default)]
    pub border_left_width: String,
    #[serde(default)]
    pub text_align: String,
    #[serde(default)]
    pub text_decoration: String,
    #[serde(default)]
    pub text_transform: String,
    #[serde(default)]
    pub font_style: String,
    #[serde(default)]
    pub word_spacing: String,
    #[serde(default)]
    pub text_indent: String,
    #[serde(default)]
    pub overflow: String,
    #[serde(default)]
    pub z_index: String,
    #[serde(default)]
    pub min_width: String,
    #[serde(default)]
    pub max_width: String,
    #[serde(default)]
    pub min_height: String,
    #[serde(default)]
    pub max_height: String,
    #[serde(default)]
    pub background_image: String,
    #[serde(default)]
    pub transform: String,
    #[serde(default)]
    pub filter: String,
    #[serde(default)]
    pub mix_blend_mode: String,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct A11yInfo {
    pub role: String,             // ARIA role or implicit role
    pub name: String,             // Accessible name (from aria-label, text, etc.)
    pub description: String,      // aria-describedby text
    pub is_focusable: bool,
    pub is_interactive: bool,
    pub tab_index: Option<i32>,
    pub aria_attributes: HashMap<String, String>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct BoundingBox {
    pub x: f32,
    pub y: f32,
    pub width: f32,
    pub height: f32,
}

/// Full page snapshot from the browser.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct PageSnapshot {
    pub url: String,
    pub title: String,
    pub dom: RenderedNode,
    pub total_nodes: u32,
    pub interactive_elements: Vec<InteractiveInfo>,
    pub forms: Vec<FormSnapshot>,
    pub links: Vec<LinkInfo>,
    pub headings: Vec<HeadingInfo>,
    pub images: Vec<ImageInfo>,
    pub tables: Vec<TableInfo>,
    pub landmarks: Vec<LandmarkInfo>,
    /// Lang attribute from <html> (for WCAG 3.1.1).
    #[serde(default)]
    pub html_lang: Option<String>,
    /// All id attributes in the document (for duplicate/ref validation).
    #[serde(default)]
    pub all_ids: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct InteractiveInfo {
    pub node_id: i64,
    pub tag: String,
    pub role: String,
    pub name: String,
    pub element_type: Option<String>,
    pub is_focusable: bool,
    pub tab_index: Option<i32>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct FormSnapshot {
    pub action: Option<String>,
    pub method: Option<String>,
    pub inputs: Vec<FormInputInfo>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct FormInputInfo {
    pub input_type: String,
    pub name: Option<String>,
    pub label: Option<String>, // Associated label text
    pub placeholder: Option<String>,
    pub required: bool,
    pub has_autocomplete: bool,
    pub autocomplete_value: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct LinkInfo {
    pub href: String,
    pub text: String,
    pub is_descriptive: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct HeadingInfo {
    pub level: u8,
    pub text: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ImageInfo {
    pub src: String,
    pub alt: Option<String>,
    pub role: Option<String>,
    pub is_decorative: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct TableInfo {
    pub has_headers: bool,
    pub has_caption: bool,
    pub header_scope: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct LandmarkInfo {
    pub role: String,
    pub label: Option<String>,
}

/// Default viewport width for browser capture.
const DEFAULT_VIEWPORT_WIDTH: u32 = 1280;
/// Default viewport height for browser capture.
const DEFAULT_VIEWPORT_HEIGHT: u32 = 720;
/// Default timeout in seconds for browser operations.
const DEFAULT_BROWSER_TIMEOUT_SECS: u64 = 30;

/// Configuration for browser connection.
#[derive(Debug, Clone)]
pub struct BrowserConfig {
    pub headless: bool,
    pub timeout: Duration,
    pub viewport_width: u32,
    pub viewport_height: u32,
    /// If true, skip the permission prompt (for CI). Set via --browser-auto-approve or WRKR_BROWSER_AUTO_APPROVE=1.
    pub auto_approve: bool,
}

impl Default for BrowserConfig {
    fn default() -> Self {
        Self {
            headless: true,
            timeout: Duration::from_secs(DEFAULT_BROWSER_TIMEOUT_SECS),
            viewport_width: DEFAULT_VIEWPORT_WIDTH,
            viewport_height: DEFAULT_VIEWPORT_HEIGHT,
            auto_approve: std::env::var("WRKR_BROWSER_AUTO_APPROVE")
                .map(|v| v == "1" || v.eq_ignore_ascii_case("true"))
                .unwrap_or(false),
        }
    }
}

/// Message shown when no CDP-capable browser is found.
pub const NO_BROWSER_MESSAGE: &str = "No CDP-capable browser found. Install Chrome, Chromium, Edge, or Brave. \
    Firefox does not support CDP. On macOS: install from https://www.google.com/chrome/";

#[derive(Deserialize)]
struct PageSnapshotRaw {
    url: String,
    title: String,
    #[serde(default)]
    dom: Option<RenderedNode>,
    total_nodes: u32,
    #[serde(default)]
    interactive_elements: Vec<InteractiveInfo>,
    #[serde(default)]
    forms: Vec<FormSnapshot>,
    #[serde(default)]
    links: Vec<LinkInfo>,
    #[serde(default)]
    headings: Vec<HeadingInfo>,
    #[serde(default)]
    images: Vec<ImageInfo>,
    #[serde(default)]
    tables: Vec<TableInfo>,
    #[serde(default)]
    landmarks: Vec<LandmarkInfo>,
    #[serde(default)]
    html_lang: Option<String>,
    #[serde(default)]
    all_ids: Vec<String>,
}

pub fn parse_page_snapshot(json_val: serde_json::Value) -> Result<PageSnapshot> {
    let raw: PageSnapshotRaw = serde_json::from_value(json_val)
        .context("failed to deserialize page snapshot")?;

    let placeholder = RenderedNode {
        node_id: 0,
        tag: "body".to_string(),
        text_content: String::new(),
        attributes: HashMap::new(),
        children: vec![],
        computed_styles: ComputedStyles::default(),
        accessibility: A11yInfo::default(),
        is_visible: true,
        bounding_box: None,
    };

    Ok(PageSnapshot {
        url: raw.url,
        title: raw.title,
        dom: raw.dom.unwrap_or(placeholder),
        total_nodes: raw.total_nodes,
        interactive_elements: raw.interactive_elements,
        forms: raw.forms,
        links: raw.links,
        headings: raw.headings,
        images: raw.images,
        tables: raw.tables,
        landmarks: raw.landmarks,
        html_lang: raw.html_lang,
        all_ids: raw.all_ids,
    })
}

/// Injected JavaScript that captures the full DOM with computed styles and a11y info.
pub const CAPTURE_SCRIPT: &str = r#"
(() => {
    const IMPLICIT_ROLES = {
        'a[href]': 'link', 'button': 'button', 'input[type=text]': 'textbox',
        'input[type=checkbox]': 'checkbox', 'input[type=radio]': 'radio',
        'input[type=submit]': 'button', 'input[type=search]': 'searchbox',
        'select': 'combobox', 'textarea': 'textbox', 'img[alt]': 'img',
        'img:not([alt])': 'presentation', 'table': 'table', 'form': 'form',
        'nav': 'navigation', 'main': 'main', 'aside': 'complementary',
        'header': 'banner', 'footer': 'contentinfo', 'section[aria-label]': 'region',
        'article': 'article', 'ul': 'list', 'ol': 'list', 'li': 'listitem',
        'h1': 'heading', 'h2': 'heading', 'h3': 'heading',
        'h4': 'heading', 'h5': 'heading', 'h6': 'heading',
        'dialog': 'dialog', 'details': 'group', 'summary': 'button',
        'fieldset': 'group', 'legend': 'legend', 'output': 'status',
        'progress': 'progressbar', 'meter': 'meter',
    };

    function getImplicitRole(el) {
        const explicit = el.getAttribute('role');
        if (explicit) return explicit;
        for (const [selector, role] of Object.entries(IMPLICIT_ROLES)) {
            try { if (el.matches(selector)) return role; } catch(e) {}
        }
        return '';
    }

    function getAccessibleName(el) {
        const labelledby = el.getAttribute('aria-labelledby');
        if (labelledby) {
            const parts = labelledby.split(/\s+/).map(id => {
                const ref = document.getElementById(id);
                return ref ? ref.textContent.trim() : '';
            }).filter(Boolean);
            if (parts.length) return parts.join(' ');
        }
        const ariaLabel = el.getAttribute('aria-label');
        if (ariaLabel) return ariaLabel;
        if (el.id) {
            const label = document.querySelector('label[for="' + CSS.escape(el.id) + '"]');
            if (label) return label.textContent.trim();
        }
        const parentLabel = el.closest('label');
        if (parentLabel) return parentLabel.textContent.trim();
        if (el.title) return el.title;
        if (el.alt) return el.alt;
        return (el.textContent && el.textContent.trim().substring(0, 200)) || '';
    }

    function isVisible(el, cs) {
        if (cs.display === 'none') return false;
        if (cs.visibility === 'hidden') return false;
        if (parseFloat(cs.opacity) === 0) return false;
        const rect = el.getBoundingClientRect();
        if (rect.width === 0 && rect.height === 0) return false;
        return true;
    }

    function walkDOM(node) {
        if (node.nodeType !== 1) return null;
        const tag = node.tagName.toLowerCase();
        const cs = getComputedStyle(node);
        const rect = node.getBoundingClientRect();
        const attrs = {};
        for (const attr of node.attributes) {
            attrs[attr.name] = attr.value;
        }
        const ariaAttrs = {};
        for (const attr of node.attributes) {
            if (attr.name.startsWith('aria-')) {
                ariaAttrs[attr.name] = attr.value;
            }
        }
        const result = {
            node_id: node.__wrkrId || (node.__wrkrId = ++walkDOM.counter),
            tag,
            text_content: (node.textContent && node.textContent.trim().substring(0, 500)) || '',
            attributes: attrs,
            children: [],
            computed_styles: {
                color: cs.color,
                background_color: cs.backgroundColor,
                font_size: parseFloat(cs.fontSize) || 16,
                font_weight: parseFloat(cs.fontWeight) || 400,
                display: cs.display,
                visibility: cs.visibility,
                opacity: parseFloat(cs.opacity) || 1.0,
                position: cs.position,
                cursor: cs.cursor,
                font_family: cs.fontFamily || '',
                line_height: cs.lineHeight || '',
                letter_spacing: cs.letterSpacing || '',
                border_radius: cs.borderRadius || '',
                border_top_left_radius: cs.borderTopLeftRadius || '',
                border_top_right_radius: cs.borderTopRightRadius || '',
                border_bottom_right_radius: cs.borderBottomRightRadius || '',
                border_bottom_left_radius: cs.borderBottomLeftRadius || '',
                padding: cs.padding || '',
                padding_top: cs.paddingTop || '',
                padding_right: cs.paddingRight || '',
                padding_bottom: cs.paddingBottom || '',
                padding_left: cs.paddingLeft || '',
                margin: cs.margin || '',
                margin_bottom: cs.marginBottom || '',
                gap: cs.gap || '',
                flex_direction: cs.flexDirection || '',
                align_items: cs.alignItems || '',
                justify_content: cs.justifyContent || '',
                flex_wrap: cs.flexWrap || '',
                flex_grow: cs.flexGrow || '',
                flex_shrink: cs.flexShrink || '',
                flex_basis: cs.flexBasis || '',
                align_self: cs.alignSelf || '',
                box_shadow: cs.boxShadow || '',
                border: cs.border || '',
                border_top_width: cs.borderTopWidth || '',
                border_right_width: cs.borderRightWidth || '',
                border_bottom_width: cs.borderBottomWidth || '',
                border_left_width: cs.borderLeftWidth || '',
                text_align: cs.textAlign || '',
                text_decoration: cs.textDecoration || '',
                text_transform: cs.textTransform || '',
                font_style: cs.fontStyle || '',
                word_spacing: cs.wordSpacing || '',
                text_indent: cs.textIndent || '',
                overflow: cs.overflow || '',
                z_index: cs.zIndex || '',
                min_width: cs.minWidth || '',
                max_width: cs.maxWidth || '',
                min_height: cs.minHeight || '',
                max_height: cs.maxHeight || '',
                background_image: cs.backgroundImage || '',
                transform: cs.transform || '',
                filter: cs.filter || '',
                mix_blend_mode: cs.mixBlendMode || '',
            },
            accessibility: {
                role: getImplicitRole(node),
                name: getAccessibleName(node),
                description: (node.getAttribute('aria-describedby') || '').split(/\s+/).map(id => {
                    const ref = document.getElementById(id);
                    return ref ? ref.textContent.trim() : '';
                }).filter(Boolean).join(' '),
                is_focusable: node.tabIndex >= 0 || ['a','button','input','select','textarea'].includes(tag),
                is_interactive: cs.cursor === 'pointer' || ['a','button','input','select','textarea','details','summary'].includes(tag),
                tab_index: node.hasAttribute('tabindex') ? node.tabIndex : null,
                aria_attributes: ariaAttrs,
            },
            is_visible: isVisible(node, cs),
            bounding_box: { x: rect.x, y: rect.y, width: rect.width, height: rect.height },
        };
        for (const child of node.children) {
            const childResult = walkDOM(child);
            if (childResult) result.children.push(childResult);
        }
        return result;
    }
    walkDOM.counter = 0;

    const dom = walkDOM(document.body);
    if (!dom) return { url: location.href, title: document.title, dom: null, total_nodes: 0, interactive_elements: [], forms: [], links: [], headings: [], images: [], tables: [], landmarks: [] };

    const interactive = [];
    document.querySelectorAll('a[href], button, input, select, textarea, [role=button], [role=link], [onclick], [tabindex]').forEach(el => {
        const cs = getComputedStyle(el);
        if (!isVisible(el, cs)) return;
        interactive.push({
            node_id: el.__wrkrId || 0,
            tag: el.tagName.toLowerCase(),
            role: getImplicitRole(el),
            name: getAccessibleName(el),
            element_type: el.getAttribute('type'),
            is_focusable: el.tabIndex >= 0,
            tab_index: el.hasAttribute('tabindex') ? el.tabIndex : null,
        });
    });

    const forms = [];
    document.querySelectorAll('form').forEach(form => {
        const inputs = [];
        form.querySelectorAll('input, select, textarea').forEach(inp => {
            const label = inp.id ? document.querySelector('label[for="' + CSS.escape(inp.id) + '"]') : null;
            const parentLabel = inp.closest('label');
            inputs.push({
                input_type: inp.getAttribute('type') || inp.tagName.toLowerCase(),
                name: inp.name || null,
                label: (label && label.textContent.trim()) || (parentLabel && parentLabel.textContent.trim()) || inp.getAttribute('aria-label') || null,
                placeholder: inp.placeholder || null,
                required: inp.required,
                has_autocomplete: inp.hasAttribute('autocomplete'),
                autocomplete_value: inp.getAttribute('autocomplete'),
            });
        });
        forms.push({ action: form.action || null, method: form.method || null, inputs });
    });

    const links = [];
    document.querySelectorAll('a[href]').forEach(a => {
        const text = (a.textContent && a.textContent.trim()) || a.getAttribute('aria-label') || '';
        const bad = /^(click here|here|link|read more|more|learn more)$/i;
        links.push({ href: a.href, text: text.substring(0, 200), is_descriptive: text.length > 0 && !bad.test(text) });
    });

    const headings = [];
    document.querySelectorAll('h1,h2,h3,h4,h5,h6').forEach(h => {
        headings.push({ level: parseInt(h.tagName[1]), text: (h.textContent && h.textContent.trim().substring(0, 200)) || '' });
    });

    const images = [];
    document.querySelectorAll('img').forEach(img => {
        const alt = img.getAttribute('alt');
        const role = img.getAttribute('role');
        images.push({ src: img.src, alt, role, is_decorative: alt === '' || role === 'presentation' || role === 'none' });
    });

    const tables = [];
    document.querySelectorAll('table').forEach(t => {
        tables.push({ has_headers: t.querySelector('th') !== null, has_caption: t.querySelector('caption') !== null, header_scope: !!t.querySelector('th[scope]') });
    });

    const landmarks = [];
    document.querySelectorAll('nav, main, aside, header, footer, [role=navigation], [role=main], [role=complementary], [role=banner], [role=contentinfo], [role=region], [role=search]').forEach(el => {
        landmarks.push({ role: getImplicitRole(el), label: el.getAttribute('aria-label') || null });
    });

    const htmlLang = document.documentElement ? document.documentElement.getAttribute('lang') : null;
    const allIds = [];
    document.querySelectorAll('[id]').forEach(el => { if (el.id) allIds.push(el.id); });

    return {
        url: location.href,
        title: document.title,
        dom,
        total_nodes: walkDOM.counter,
        interactive_elements: interactive,
        forms,
        links,
        headings,
        images,
        tables,
        landmarks,
        html_lang: htmlLang,
        all_ids: allIds,
    };
})()
"#;

/// Resolve which browser to use: detect, filter CDP-capable, ask permission.
/// Returns Ok(Some(browser)) if approved, Ok(None) if user denied, Err if none found.
pub fn resolve_browser(config: &BrowserConfig) -> Result<Option<DetectedBrowser>, anyhow::Error> {
    let browsers = detect_browsers();
    let cdp_browser = browsers.into_iter().find(|b| b.supports_cdp);
    let Some(browser) = cdp_browser else {
        return Err(anyhow::anyhow!("{}", NO_BROWSER_MESSAGE));
    };
    if !ask_browser_permission(&browser, config.auto_approve) {
        return Ok(None);
    }
    Ok(Some(browser))
}

/// Capture a full page snapshot from a live URL.
#[cfg(feature = "browser")]
pub async fn capture_page(url: &str, config: &BrowserConfig) -> Result<PageSnapshot> {
    capture_page_impl(url, config).await
}

#[cfg(not(feature = "browser"))]
pub async fn capture_page(_url: &str, _config: &BrowserConfig) -> Result<PageSnapshot> {
    anyhow::bail!("wrkr built without browser support — rebuild with --features full")
}

#[cfg(feature = "browser")]
async fn capture_page_impl(url: &str, config: &BrowserConfig) -> Result<PageSnapshot> {
    use chromiumoxide::browser::{Browser, BrowserConfig as ChromeConfig};
    use futures::StreamExt;

    let browser_to_use = match resolve_browser(config)? {
        Some(b) => b,
        None => {
            anyhow::bail!("Browser launch denied by user. Skipping browser-dependent tests.");
        }
    };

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
    let chrome_config = chrome_builder
        .build()
        .map_err(anyhow::Error::msg)
        .context("failed to build browser config")?;

    let (mut browser, mut handler) = Browser::launch(chrome_config)
        .await
        .context("failed to launch browser")?;

    let handle = tokio::spawn(async move {
        while let Some(h) = handler.next().await {
            if h.is_err() {
                break;
            }
        }
    });

    let page = browser
        .new_page(url)
        .await
        .context("failed to open page")?;

    page.wait_for_navigation().await.ok();
    tokio::time::sleep(Duration::from_millis(500)).await;

    let result = page
        .evaluate(CAPTURE_SCRIPT)
        .await
        .context("failed to execute capture script")?;

    let json_val = result
        .into_value::<serde_json::Value>()
        .context("failed to get evaluation result")?;

    let snapshot = parse_page_snapshot(json_val)?;

    browser.close().await.ok();
    handle.abort();

    Ok(snapshot)
}

/// Capture a full-page PNG screenshot via CDP.
/// Returns raw PNG bytes.
#[cfg(feature = "browser")]
pub async fn capture_screenshot(url: &str, config: &BrowserConfig, full_page: bool) -> Result<Vec<u8>> {
    capture_screenshot_impl(url, config, full_page).await
}

#[cfg(not(feature = "browser"))]
pub async fn capture_screenshot(_url: &str, _config: &BrowserConfig, _full_page: bool) -> Result<Vec<u8>> {
    anyhow::bail!("wrkr built without browser support — rebuild with --features full")
}

#[cfg(feature = "browser")]
async fn capture_screenshot_impl(url: &str, config: &BrowserConfig, full_page: bool) -> Result<Vec<u8>> {
    use chromiumoxide::browser::{Browser, BrowserConfig as ChromeConfig};
    use chromiumoxide::page::ScreenshotParams;
    use futures::StreamExt;

    let browser_to_use = match resolve_browser(config)? {
        Some(b) => b,
        None => anyhow::bail!("Browser launch denied by user."),
    };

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
    let chrome_config = chrome_builder.build().map_err(anyhow::Error::msg)?;

    let (mut browser, mut handler) = Browser::launch(chrome_config).await.context("failed to launch browser")?;
    let handle = tokio::spawn(async move { while let Some(h) = handler.next().await { if h.is_err() { break; } } });

    let page = browser.new_page(url).await.context("failed to open page")?;
    page.wait_for_navigation().await.ok();
    tokio::time::sleep(Duration::from_millis(800)).await;

    let params = ScreenshotParams::builder().full_page(full_page).build();
    let png_bytes = page.screenshot(params).await.context("screenshot failed")?;

    browser.close().await.ok();
    handle.abort();

    Ok(png_bytes)
}

/// Capture both a PageSnapshot (DOM + styles) and a PNG screenshot in a single browser session.
#[cfg(feature = "browser")]
pub async fn capture_page_with_screenshot(
    url: &str,
    config: &BrowserConfig,
    full_page: bool,
) -> Result<(PageSnapshot, Vec<u8>)> {
    use chromiumoxide::browser::{Browser, BrowserConfig as ChromeConfig};
    use chromiumoxide::page::ScreenshotParams;
    use futures::StreamExt;

    let browser_to_use = match resolve_browser(config)? {
        Some(b) => b,
        None => anyhow::bail!("Browser launch denied by user."),
    };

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
    let chrome_config = chrome_builder.build().map_err(anyhow::Error::msg)?;

    let (mut browser, mut handler) = Browser::launch(chrome_config).await.context("failed to launch browser")?;
    let handle = tokio::spawn(async move { while let Some(h) = handler.next().await { if h.is_err() { break; } } });

    let page = browser.new_page(url).await.context("failed to open page")?;
    page.wait_for_navigation().await.ok();
    tokio::time::sleep(Duration::from_millis(800)).await;

    let result = page.evaluate(CAPTURE_SCRIPT).await.context("capture script failed")?;
    let json_val = result.into_value::<serde_json::Value>().context("failed to get result")?;
    let snapshot = parse_page_snapshot(json_val)?;

    let params = ScreenshotParams::builder().full_page(full_page).build();
    let png_bytes = page.screenshot(params).await.context("screenshot failed")?;

    browser.close().await.ok();
    handle.abort();

    Ok((snapshot, png_bytes))
}

#[cfg(not(feature = "browser"))]
pub async fn capture_page_with_screenshot(
    _url: &str,
    _config: &BrowserConfig,
    _full_page: bool,
) -> Result<(PageSnapshot, Vec<u8>)> {
    anyhow::bail!("wrkr built without browser support — rebuild with --features full")
}

/// Capture multiple pages (crawl from a starting URL).
#[cfg(feature = "browser")]
pub async fn capture_site(
    start_url: &str,
    config: &BrowserConfig,
    max_pages: usize,
) -> Result<Vec<PageSnapshot>> {
    capture_site_impl(start_url, config, max_pages).await
}

#[cfg(not(feature = "browser"))]
pub async fn capture_site(
    _start_url: &str,
    _config: &BrowserConfig,
    _max_pages: usize,
) -> Result<Vec<PageSnapshot>> {
    anyhow::bail!("wrkr built without browser support — rebuild with --features full")
}

#[cfg(feature = "browser")]
async fn capture_site_impl(
    start_url: &str,
    config: &BrowserConfig,
    max_pages: usize,
) -> Result<Vec<PageSnapshot>> {
    use chromiumoxide::browser::{Browser, BrowserConfig as ChromeConfig};
    use futures::StreamExt;

    let browser_to_use = match resolve_browser(config)? {
        Some(b) => b,
        None => {
            anyhow::bail!("Browser launch denied by user. Skipping browser-dependent tests.");
        }
    };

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
    let chrome_config = chrome_builder
        .build()
        .map_err(anyhow::Error::msg)
        .context("failed to build browser config")?;

    let (mut browser, mut handler) = Browser::launch(chrome_config)
        .await
        .context("failed to launch browser")?;

    let handle = tokio::spawn(async move {
        while let Some(h) = handler.next().await {
            if h.is_err() {
                break;
            }
        }
    });

    let mut visited: HashSet<String> = HashSet::new();
    let mut to_visit: Vec<String> = vec![start_url.to_string()];
    let mut snapshots: Vec<PageSnapshot> = Vec::new();

    while !to_visit.is_empty() && snapshots.len() < max_pages {
        let url = to_visit.pop().unwrap();
        let url_normalized = normalize_url(&url);
        if visited.contains(&url_normalized) {
            continue;
        }
        visited.insert(url_normalized.clone());

        let page = match browser.new_page(&url).await {
            Ok(p) => p,
            Err(_) => continue,
        };

        page.wait_for_navigation().await.ok();
        tokio::time::sleep(Duration::from_millis(500)).await;

        let result = match page.evaluate(CAPTURE_SCRIPT).await {
            Ok(r) => r,
            Err(_) => continue,
        };

        let json_val = match result.into_value::<serde_json::Value>() {
            Ok(v) => v,
            Err(_) => continue,
        };

        let snapshot: PageSnapshot = match parse_page_snapshot(json_val) {
            Ok(s) => s,
            Err(_) => continue,
        };

        let base_origin = origin_from_url(&snapshot.url);

        for link in &snapshot.links {
            let link_origin = origin_from_url(&link.href);
            if link_origin == base_origin {
                let norm = normalize_url(&link.href);
                if !visited.contains(&norm) {
                    to_visit.push(link.href.clone());
                }
            }
        }

        snapshots.push(snapshot);
    }

    browser.close().await.ok();
    handle.abort();

    Ok(snapshots)
}

fn normalize_url(url: &str) -> String {
    let mut s = url.to_string();
    if s.ends_with('/') && s.len() > 1 {
        s.pop();
    }
    s
}

/// Check if a CDP-capable browser is available on the system.
pub fn is_chrome_available() -> bool {
    detect_browsers().into_iter().any(|b| b.supports_cdp)
}

fn origin_from_url(url: &str) -> String {
    let after_proto = url
        .strip_prefix("https://")
        .or_else(|| url.strip_prefix("http://"));
    match after_proto {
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

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Write;

    #[tokio::test]
    #[ignore]
    async fn browser_bridge_integration_test() {
        if !is_chrome_available() {
            return;
        }

        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let port = listener.local_addr().unwrap().port();

        let html = r##"<!DOCTYPE html>
<html lang="en">
<head><title>Test Page</title></head>
<body>
  <a href="#main">Skip to content</a>
  <nav role="navigation">
    <a href="/home">Home</a>
    <a href="/about">About</a>
  </nav>
  <main id="main" role="main">
    <h1>Test Heading</h1>
    <form aria-label="Login form">
      <label for="email">Email</label>
      <input type="email" id="email" name="email" />
      <label for="password">Password</label>
      <input type="password" id="password" name="password" />
      <button type="submit">Submit</button>
    </form>
    <a href="/">Link</a>
    <img src="/img1.png" alt="With alt" />
    <img src="/img2.png" />
    <table><tr><th>Header</th><td>Data</td></tr></table>
    <div onclick="alert()" style="cursor: pointer">Click me (no keyboard)</div>
  </main>
</body>
</html>"##;

        let response = format!(
            "HTTP/1.1 200 OK\r\nContent-Type: text/html\r\nContent-Length: {}\r\n\r\n{}",
            html.len(),
            html
        );
        let response_bytes = response.into_bytes();

        let _server_handle = std::thread::spawn(move || {
            for stream in listener.incoming().take(10) {
                if let Ok(mut s) = stream {
                    let _ = s.write_all(&response_bytes);
                    let _ = s.flush();
                }
            }
        });

        let url = format!("http://127.0.0.1:{}", port);
        let config = BrowserConfig {
            auto_approve: true,
            ..Default::default()
        };
        let snapshot = match capture_page(&url, &config).await {
            Ok(s) => s,
            Err(_) => return,
        };

        // Structure assertions
        assert_eq!(snapshot.title, "Test Page");
        assert_eq!(snapshot.forms.len(), 1);
        assert_eq!(snapshot.forms[0].inputs.len(), 2);
        assert!(!snapshot.headings.is_empty());
        assert_eq!(snapshot.headings[0].level, 1);
        assert!(!snapshot.links.is_empty());
        assert!(!snapshot.images.is_empty());
        assert!(!snapshot.interactive_elements.is_empty());
        assert!(!snapshot.dom.children.is_empty());

        // Rendered accessibility checks
        let a11y_issues = crate::a11y::check_rendered_accessibility(&snapshot);
        let img_issues: Vec<_> = a11y_issues.iter()
            .filter(|i| matches!(i.rule, crate::a11y::A11yRule::ImgAltText))
            .collect();
        assert!(!img_issues.is_empty(), "should detect img without alt text in rendered DOM");

        // User journey simulation
        let journey = crate::a11y::simulate_keyboard_journey(&snapshot);
        assert!(!journey.tab_order.is_empty(), "should find focusable elements");
        // The skip link, nav links, form inputs, and submit button should all be in tab order
        let link_count = journey.tab_order.iter().filter(|e| e.tag == "a").count();
        assert!(link_count >= 2, "should find at least 2 links in tab order");
        let input_count = journey.tab_order.iter().filter(|e| e.tag == "input").count();
        assert!(input_count >= 2, "should find at least 2 inputs in tab order");
    }

    #[test]
    fn page_snapshot_deserializes_from_sample_json() {
        let json = serde_json::json!({
            "url": "https://example.com",
            "title": "Example",
            "dom": {
                "node_id": 1,
                "tag": "body",
                "text_content": "Hello",
                "attributes": {},
                "children": [],
                "computed_styles": {
                    "color": "rgb(0,0,0)",
                    "background_color": "rgb(255,255,255)",
                    "font_size": 16.0,
                    "font_weight": 400.0,
                    "display": "block",
                    "visibility": "visible",
                    "opacity": 1.0,
                    "position": "static",
                    "cursor": "auto"
                },
                "accessibility": {
                    "role": "",
                    "name": "",
                    "description": "",
                    "is_focusable": false,
                    "is_interactive": false,
                    "tab_index": null,
                    "aria_attributes": {}
                },
                "is_visible": true,
                "bounding_box": {"x": 0.0, "y": 0.0, "width": 800.0, "height": 600.0}
            },
            "total_nodes": 1,
            "interactive_elements": [],
            "forms": [],
            "links": [],
            "headings": [],
            "images": [],
            "tables": [],
            "landmarks": []
        });
        let snapshot = parse_page_snapshot(json).unwrap();
        assert_eq!(snapshot.url, "https://example.com");
        assert_eq!(snapshot.title, "Example");
        assert_eq!(snapshot.dom.tag, "body");
        assert_eq!(snapshot.dom.text_content, "Hello");
        assert_eq!(snapshot.total_nodes, 1);
    }

    #[test]
    fn rendered_node_tree_building() {
        let child = RenderedNode {
            node_id: 2,
            tag: "span".to_string(),
            text_content: "child".to_string(),
            attributes: HashMap::new(),
            children: vec![],
            computed_styles: ComputedStyles::default(),
            accessibility: A11yInfo::default(),
            is_visible: true,
            bounding_box: None,
        };
        let root = RenderedNode {
            node_id: 1,
            tag: "div".to_string(),
            text_content: "".to_string(),
            attributes: HashMap::new(),
            children: vec![child],
            computed_styles: ComputedStyles::default(),
            accessibility: A11yInfo::default(),
            is_visible: true,
            bounding_box: None,
        };
        assert_eq!(root.children.len(), 1);
        assert_eq!(root.children[0].tag, "span");
    }

    #[test]
    fn config_defaults() {
        let config = BrowserConfig::default();
        assert!(config.headless);
        assert_eq!(config.timeout, Duration::from_secs(30));
        assert_eq!(config.viewport_width, 1280);
        assert_eq!(config.viewport_height, 720);
    }

    #[test]
    fn origin_from_url_extracts_correctly() {
        assert_eq!(
            origin_from_url("https://example.com/path/to/page"),
            "https://example.com"
        );
        assert_eq!(
            origin_from_url("http://localhost:3000/foo"),
            "http://localhost:3000"
        );
    }

    #[test]
    fn browser_preference_rank_ordering() {
        assert!(browser_preference_rank("Google Chrome") < browser_preference_rank("Chromium"));
        assert!(browser_preference_rank("Chromium") < browser_preference_rank("Microsoft Edge"));
        assert!(browser_preference_rank("Edge") < browser_preference_rank("Brave"));
    }

    #[test]
    fn parse_permission_response_accepts_y_and_yes() {
        assert!(parse_permission_response("y"));
        assert!(parse_permission_response("Y"));
        assert!(parse_permission_response("yes"));
        assert!(parse_permission_response("YES"));
        assert!(parse_permission_response("  y  "));
        assert!(parse_permission_response("  yes  \n"));
    }

    #[test]
    fn parse_permission_response_rejects_other() {
        assert!(!parse_permission_response("n"));
        assert!(!parse_permission_response("no"));
        assert!(!parse_permission_response(""));
        assert!(!parse_permission_response("yep"));
        assert!(!parse_permission_response("true"));
    }

    #[test]
    fn ask_browser_permission_auto_approve_returns_true() {
        let browser = DetectedBrowser {
            name: "Test Browser".to_string(),
            path: std::path::PathBuf::from("/fake/path"),
            supports_cdp: true,
        };
        assert!(ask_browser_permission(&browser, true));
    }

    #[test]
    fn no_browser_message_contains_install_hint() {
        assert!(NO_BROWSER_MESSAGE.contains("Chrome"));
        assert!(NO_BROWSER_MESSAGE.contains("CDP"));
        assert!(NO_BROWSER_MESSAGE.contains("Firefox"));
    }
}

// ─── Network Monitor (CDP) ─────────────────────────────────────────────────

use crate::trace_analyzer::CapturedRequest;

/// Collects HTTP requests/responses via CDP Network domain events.
#[derive(Clone)]
pub struct NetworkMonitor {
    pub requests: std::sync::Arc<std::sync::Mutex<Vec<CapturedRequest>>>,
    running: std::sync::Arc<std::sync::atomic::AtomicBool>,
}

impl NetworkMonitor {
    pub fn new() -> Self {
        Self {
            requests: std::sync::Arc::new(std::sync::Mutex::new(Vec::new())),
            running: std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false)),
        }
    }

    pub fn stop(&self) {
        self.running.store(false, std::sync::atomic::Ordering::Relaxed);
    }

    pub fn collect(self) -> Vec<CapturedRequest> {
        self.stop();
        std::sync::Arc::try_unwrap(self.requests)
            .map(|m| m.into_inner().unwrap_or_default())
            .unwrap_or_default()
    }
}

/// Convert chromiumoxide Headers (serde_json::Value) to HashMap.
#[cfg(feature = "browser")]
fn headers_to_map(
    headers: &chromiumoxide::cdp::browser_protocol::network::Headers,
) -> std::collections::HashMap<String, String> {
    let mut map = std::collections::HashMap::new();
    if let Some(obj) = headers.inner().as_object() {
        for (k, v) in obj {
            map.insert(k.clone(), v.as_str().unwrap_or("").to_string());
        }
    }
    map
}

/// Start capturing network traffic from a chromiumoxide Page.
///
/// Returns a `NetworkMonitor` that accumulates `CapturedRequest` entries.
/// Call `monitor.collect()` when done to drain all captured requests.
#[cfg(feature = "browser")]
pub async fn start_network_capture(
    page: &chromiumoxide::Page,
) -> anyhow::Result<NetworkMonitor> {
    use chromiumoxide::cdp::browser_protocol::network::{
        EnableParams, EventRequestWillBeSent, EventResponseReceived,
        GetResponseBodyParams,
    };
    use futures::StreamExt;
    use std::collections::HashMap;
    use std::sync::{Arc, Mutex};

    let enable = EnableParams {
        max_total_buffer_size: None,
        max_resource_buffer_size: None,
        max_post_data_size: Some(1_048_576),
    };
    page.execute(enable).await?;

    let monitor = NetworkMonitor::new();
    monitor.running.store(true, std::sync::atomic::Ordering::Relaxed);

    // Pending requests: request_id -> (url, method, headers, body, timestamp)
    type PendingMap = Arc<Mutex<HashMap<String, (String, String, HashMap<String, String>, Option<String>, u64)>>>;
    let pending: PendingMap = Arc::new(Mutex::new(HashMap::new()));

    // Request listener
    let mut req_events = page.event_listener::<EventRequestWillBeSent>().await?;
    let pending_clone = pending.clone();
    let running = monitor.running.clone();
    tokio::spawn(async move {
        while let Some(event) = req_events.next().await {
            if !running.load(std::sync::atomic::Ordering::Relaxed) { break; }
            let rid = format!("{:?}", event.request_id);
            let headers = headers_to_map(&event.request.headers);
            let ts = (event.timestamp.inner() * 1000.0) as u64;
            if let Ok(mut map) = pending_clone.lock() {
                map.insert(rid, (
                    event.request.url.clone(),
                    event.request.method.clone(),
                    headers,
                    None,
                    ts,
                ));
            }
        }
    });

    // Response listener
    let mut resp_events = page.event_listener::<EventResponseReceived>().await?;
    let pending_clone2 = pending.clone();
    let requests = monitor.requests.clone();
    let page_clone = page.clone();
    let running2 = monitor.running.clone();
    tokio::spawn(async move {
        while let Some(event) = resp_events.next().await {
            if !running2.load(std::sync::atomic::Ordering::Relaxed) { break; }
            let rid = format!("{:?}", event.request_id);
            let pending_entry = pending_clone2.lock().ok()
                .and_then(|mut map| map.remove(&rid));

            if let Some((url, method, req_headers, req_body, req_ts)) = pending_entry {
                let resp_ts = (event.timestamp.inner() * 1000.0) as u64;
                let duration = resp_ts.saturating_sub(req_ts);

                let resp_headers = headers_to_map(&event.response.headers);

                // Attempt to fetch response body
                let body = page_clone.execute(GetResponseBodyParams {
                    request_id: event.request_id.clone(),
                }).await.ok().map(|b| b.body.clone());

                let captured = CapturedRequest {
                    request_id: rid,
                    url,
                    method,
                    status: event.response.status as u16,
                    request_headers: req_headers,
                    response_headers: resp_headers,
                    request_body: req_body,
                    response_body: body,
                    timestamp_ms: req_ts,
                    initiator_stack: None,
                    duration_ms: duration,
                };

                if let Ok(mut reqs) = requests.lock() {
                    reqs.push(captured);
                }
            }
        }
    });

    Ok(monitor)
}

#[cfg(not(feature = "browser"))]
pub async fn start_network_capture(
    _page: &(),
) -> anyhow::Result<NetworkMonitor> {
    anyhow::bail!("wrkr built without browser support")
}

/// JavaScript sensor to inject into pages for capturing fetch/XHR call stacks.
/// Wraps `window.fetch` and `XMLHttpRequest` to capture the JS initiator stack.
pub const NETWORK_SENSOR_JS: &str = r#"
(function() {
    if (window.__wrkr_network_sensor) return;
    window.__wrkr_network_sensor = true;
    window.__wrkr_network_stacks = {};

    const origFetch = window.fetch;
    window.fetch = function(...args) {
        const url = typeof args[0] === 'string' ? args[0] : args[0]?.url || '';
        const stack = new Error().stack;
        window.__wrkr_network_stacks[url] = stack;
        return origFetch.apply(this, args);
    };

    const origOpen = XMLHttpRequest.prototype.open;
    XMLHttpRequest.prototype.open = function(method, url, ...rest) {
        this.__wrkr_url = url;
        this.__wrkr_stack = new Error().stack;
        return origOpen.call(this, method, url, ...rest);
    };
    const origSend = XMLHttpRequest.prototype.send;
    XMLHttpRequest.prototype.send = function(...args) {
        if (this.__wrkr_url) {
            window.__wrkr_network_stacks[this.__wrkr_url] = this.__wrkr_stack;
        }
        return origSend.apply(this, args);
    };
})();
"#;
