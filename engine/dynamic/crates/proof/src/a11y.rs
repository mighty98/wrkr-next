//! Accessibility Testing — parse HTML/JSX/TSX with tree-sitter and check WCAG 2.1 AA rules.
//!
//! Uses tree-sitter for accurate AST parsing: HTML grammar for .html, TSX grammar for .tsx/.jsx.
//! No regex — walks the actual AST to build a DOM-like structure for WCAG analysis.
//!
//! Also supports `check_rendered_accessibility` which runs against a real rendered DOM
//! from the browser bridge (actual getComputedStyle, focus order, etc.).

use crate::browser::{PageSnapshot, RenderedNode};
use wrkr_parser::Language;
use std::collections::{HashMap, HashSet};
use tree_sitter::{Node, Parser};

/// WCAG 2.1 AA accessibility rules.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum A11yRule {
    ImgAltText,
    AriaLabels,
    HeadingHierarchy,
    FormLabels,
    ButtonText,
    LinkText,
    ColorContrast,
    KeyboardAccessible,
    LangAttribute,
    TableHeaders,
    AutocompleteAttribute,
    NoAutoplay,
    SkipNavigation,
    UniqueIds,
    RoleAttributes,
}

/// Severity of an accessibility issue.
#[derive(Debug, Clone, Copy, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
pub enum A11ySeverity {
    Error,
    Warning,
    Info,
}

/// An accessibility issue found in the source.
#[derive(Debug, Clone)]
pub struct A11yIssue {
    pub rule: A11yRule,
    pub severity: A11ySeverity,
    pub message: String,
    pub element: String,
    pub line: u32,
    pub suggestion: String,
    pub wcag_criterion: &'static str,
}

/// DOM-like node built from tree-sitter AST for accessibility analysis.
#[derive(Debug, Clone)]
pub struct DomNode {
    pub tag: String,
    pub attributes: HashMap<String, String>,
    pub children: Vec<DomNode>,
    pub text_content: String,
    pub line: u32,
    pub source_snippet: String,
}

impl DomNode {
    fn new(tag: String, line: u32, source_snippet: String) -> Self {
        Self {
            tag,
            attributes: HashMap::new(),
            children: Vec::new(),
            text_content: String::new(),
            line,
            source_snippet,
        }
    }

    fn get_attr(&self, name: &str) -> Option<&str> {
        self.attributes.get(name).map(|s| s.as_str())
    }

    fn has_attr(&self, name: &str) -> bool {
        self.attributes.contains_key(name)
    }

    /// Recursively collect all descendant nodes (including self) in document order.
    fn flatten(&self) -> Vec<&DomNode> {
        let mut out = vec![self];
        for child in &self.children {
            out.extend(child.flatten());
        }
        out
    }

    /// Get combined text content of this node and all descendants.
    fn full_text(&self) -> String {
        let mut s = self.text_content.clone();
        for child in &self.children {
            s.push_str(&child.full_text());
        }
        s
    }
}

// ---------------------------------------------------------------------------
// Rendered DOM accessibility (browser bridge)
// ---------------------------------------------------------------------------

/// Run WCAG 2.1 AA accessibility checks against a real rendered page.
/// This is the gold-standard: it checks the actual DOM as a user/screen reader sees it.
pub fn check_rendered_accessibility(snapshot: &PageSnapshot) -> Vec<A11yIssue> {
    let mut issues = Vec::new();

    check_rendered_images(snapshot, &mut issues);
    check_rendered_forms(snapshot, &mut issues);
    check_rendered_headings(snapshot, &mut issues);
    check_rendered_links(snapshot, &mut issues);
    check_rendered_contrast(&snapshot.dom, None, &mut issues);
    check_rendered_keyboard(snapshot, &mut issues);
    check_rendered_landmarks(snapshot, &mut issues);
    check_rendered_tables(snapshot, &mut issues);
    check_rendered_language(snapshot, &mut issues);
    check_rendered_ids(snapshot, &mut issues);
    check_rendered_autoplay(&snapshot.dom, &mut issues);
    check_rendered_skip_nav(snapshot, &mut issues);
    check_rendered_autocomplete(snapshot, &mut issues);
    check_rendered_aria_refs(&snapshot.dom, snapshot, &mut issues);
    check_rendered_focus_order(snapshot, &mut issues);

    issues
}

fn check_rendered_images(snapshot: &PageSnapshot, issues: &mut Vec<A11yIssue>) {
    for img in &snapshot.images {
        match &img.alt {
            None => {
                if img.role.as_deref() != Some("presentation") && img.role.as_deref() != Some("none") {
                    issues.push(A11yIssue {
                        rule: A11yRule::ImgAltText,
                        severity: A11ySeverity::Error,
                        message: "Image missing alt attribute".to_string(),
                        element: format!("<img src=\"{}\">", img.src),
                        line: 0,
                        suggestion: "Add alt=\"description of image\" to convey meaning to screen readers".to_string(),
                        wcag_criterion: "1.1.1",
                    });
                }
            }
            Some(alt) if alt.is_empty() => {
                if img.role.as_deref() != Some("presentation") && img.role.as_deref() != Some("none") && !img.is_decorative {
                    issues.push(A11yIssue {
                        rule: A11yRule::ImgAltText,
                        severity: A11ySeverity::Warning,
                        message: "Image has empty alt attribute".to_string(),
                        element: format!("<img src=\"{}\">", img.src),
                        line: 0,
                        suggestion: "Use alt=\"\" only for decorative images; add role=\"presentation\" or provide descriptive alt".to_string(),
                        wcag_criterion: "1.1.1",
                    });
                }
            }
            Some(alt) => {
                if looks_like_filename(alt) {
                    issues.push(A11yIssue {
                        rule: A11yRule::ImgAltText,
                        severity: A11ySeverity::Warning,
                        message: format!("Image alt text appears to be a filename: \"{}\"", alt),
                        element: format!("<img src=\"{}\">", img.src),
                        line: 0,
                        suggestion: "Use descriptive alt text, not the file name".to_string(),
                        wcag_criterion: "1.1.1",
                    });
                }
            }
        }
    }
}

fn check_rendered_forms(snapshot: &PageSnapshot, issues: &mut Vec<A11yIssue>) {
    for form in &snapshot.forms {
        for inp in &form.inputs {
            let has_label = inp.label.as_ref().map(|l| !l.is_empty()).unwrap_or(false);
            if !has_label && inp.input_type.to_lowercase() != "hidden" {
                issues.push(A11yIssue {
                    rule: A11yRule::FormLabels,
                    severity: A11ySeverity::Error,
                    message: "Form control missing label association".to_string(),
                    element: format!("<input type=\"{}\">", inp.input_type),
                    line: 0,
                    suggestion: "Add id to input and <label for=\"id\">, use aria-label, or wrap in <label>".to_string(),
                    wcag_criterion: "1.3.1",
                });
            }
        }
    }
}

fn check_rendered_headings(snapshot: &PageSnapshot, issues: &mut Vec<A11yIssue>) {
    let headings: Vec<(u32, &str)> = snapshot
        .headings
        .iter()
        .map(|h| (h.level as u32, h.text.as_str()))
        .collect();

    let mut prev_level: u32 = 0;
    for &(level, _text) in headings.iter() {
        if level > prev_level + 1 && prev_level > 0 {
            issues.push(A11yIssue {
                rule: A11yRule::HeadingHierarchy,
                severity: A11ySeverity::Warning,
                message: format!("Heading level skipped: h{} after h{}", level, prev_level),
                element: format!("<h{}>", level),
                line: 0,
                suggestion: "Use sequential heading levels (h1, h2, h3...) without skipping".to_string(),
                wcag_criterion: "1.3.1",
            });
        }
        prev_level = level;
    }

    let h1_count = headings.iter().filter(|(l, _)| *l == 1).count();
    if h1_count > 1 {
        issues.push(A11yIssue {
            rule: A11yRule::HeadingHierarchy,
            severity: A11ySeverity::Warning,
            message: format!("Multiple h1 elements found ({} total)", h1_count),
            element: "<h1>".to_string(),
            line: 0,
            suggestion: "Use exactly one h1 per page".to_string(),
            wcag_criterion: "1.3.1",
        });
    }

    if let Some(&(first_level, _)) = headings.first() {
        if first_level != 1 {
            issues.push(A11yIssue {
                rule: A11yRule::HeadingHierarchy,
                severity: A11ySeverity::Warning,
                message: format!("First heading should be h1, found h{}", first_level),
                element: format!("<h{}>", first_level),
                line: 0,
                suggestion: "Start with h1 for the main page title".to_string(),
                wcag_criterion: "1.3.1",
            });
        }
    }
}

const BAD_LINK_TEXTS_RENDERED: &[&str] = &["click here", "here", "read more", "link", "more"];

fn check_rendered_links(snapshot: &PageSnapshot, issues: &mut Vec<A11yIssue>) {
    for link in &snapshot.links {
        let text = link.text.trim().to_lowercase();
        if text.is_empty() {
            issues.push(A11yIssue {
                rule: A11yRule::LinkText,
                severity: A11ySeverity::Error,
                message: "Link has no text content".to_string(),
                element: format!("<a href=\"{}\">", link.href),
                line: 0,
                suggestion: "Add descriptive link text or aria-label".to_string(),
                wcag_criterion: "2.4.4",
            });
        } else if !link.is_descriptive
            || BAD_LINK_TEXTS_RENDERED
                .iter()
                .any(|bad| text == *bad || text.starts_with(&format!("{} ", bad)))
        {
            issues.push(A11yIssue {
                rule: A11yRule::LinkText,
                severity: A11ySeverity::Warning,
                message: "Link text should be descriptive, not generic".to_string(),
                element: format!("<a href=\"{}\">", link.href),
                line: 0,
                suggestion: "Use descriptive link text that makes sense out of context".to_string(),
                wcag_criterion: "2.4.4",
            });
        }
    }
}

fn parse_rgb_rendered(s: &str) -> Option<(f64, f64, f64)> {
    let s = s.trim();
    if s.starts_with("rgba(") {
        let inner = s
            .trim_start_matches("rgba")
            .trim_matches(|c| c == '(' || c == ')' || c == ' ');
        let parts: Vec<&str> = inner.split(',').map(|p| p.trim()).collect();
        if parts.len() >= 3 {
            let r = parts[0].parse::<f64>().ok()? / 255.0;
            let g = parts[1].parse::<f64>().ok()? / 255.0;
            let b = parts[2].parse::<f64>().ok()? / 255.0;
            return Some((r.min(1.0), g.min(1.0), b.min(1.0)));
        }
    }
    if s.starts_with("rgb(") {
        let inner = s
            .trim_start_matches("rgb")
            .trim_matches(|c| c == '(' || c == ')' || c == ' ');
        let parts: Vec<&str> = inner.split(',').map(|p| p.trim()).collect();
        if parts.len() >= 3 {
            let r = parts[0].parse::<f64>().ok()? / 255.0;
            let g = parts[1].parse::<f64>().ok()? / 255.0;
            let b = parts[2].parse::<f64>().ok()? / 255.0;
            return Some((r.min(1.0), g.min(1.0), b.min(1.0)));
        }
    }
    parse_color(s)
}

fn find_effective_background(node: &RenderedNode, parent_bg: Option<(f64, f64, f64)>) -> Option<(f64, f64, f64)> {
    let bg_str = node.computed_styles.background_color.trim();
    if bg_str.is_empty() || bg_str.eq_ignore_ascii_case("transparent") {
        return parent_bg;
    }
    parse_rgb_rendered(bg_str).or(parent_bg)
}

fn check_rendered_contrast(node: &RenderedNode, parent_bg: Option<(f64, f64, f64)>, issues: &mut Vec<A11yIssue>) {
    if !node.is_visible {
        return;
    }
    let bg = find_effective_background(node, parent_bg);

    if !node.text_content.trim().is_empty() && node.children.is_empty() {
        let fg = parse_rgb_rendered(&node.computed_styles.color);
        if let (Some(fg), Some(bg)) = (fg, bg) {
            let l1 = relative_luminance(fg.0, fg.1, fg.2);
            let l2 = relative_luminance(bg.0, bg.1, bg.2);
            let ratio = contrast_ratio(l1, l2);
            let font_size = node.computed_styles.font_size as f64;
            let font_weight = node.computed_styles.font_weight as f64;
            let is_large = font_size >= 18.0
                || (font_size >= 14.0 && font_weight >= 700.0);
            let min_ratio = if is_large { 3.0 } else { 4.5 };
            if ratio < min_ratio {
                issues.push(A11yIssue {
                    rule: A11yRule::ColorContrast,
                    severity: A11ySeverity::Error,
                    message: format!(
                        "Contrast ratio {:.2}:1 is below {:.1}:1 minimum for {} text",
                        ratio,
                        min_ratio,
                        if is_large { "large" } else { "normal" }
                    ),
                    element: format!("<{}>", node.tag),
                    line: 0,
                    suggestion: "Increase color contrast between text and background".to_string(),
                    wcag_criterion: "1.4.3",
                });
            }
        }
    }

    let next_bg = bg.or(parent_bg);
    for child in &node.children {
        check_rendered_contrast(child, next_bg, issues);
    }
}

fn check_rendered_keyboard(snapshot: &PageSnapshot, issues: &mut Vec<A11yIssue>) {
    for elem in &snapshot.interactive_elements {
        if !elem.is_focusable {
            issues.push(A11yIssue {
                rule: A11yRule::KeyboardAccessible,
                severity: A11ySeverity::Error,
                message: format!(
                    "{} element with role '{}' is not keyboard focusable",
                    elem.tag,
                    elem.role
                ),
                element: format!("<{}>", elem.tag),
                line: 0,
                suggestion: "Add tabindex=\"0\" to make the element keyboard accessible".to_string(),
                wcag_criterion: "2.1.1",
            });
        }
    }

    for elem in &snapshot.interactive_elements {
        if let Some(ti) = elem.tab_index {
            if ti > 0 {
                issues.push(A11yIssue {
                    rule: A11yRule::KeyboardAccessible,
                    severity: A11ySeverity::Warning,
                    message: format!("tabindex={} disrupts natural tab order", ti),
                    element: format!("<{}>", elem.tag),
                    line: 0,
                    suggestion: "Use tabindex=\"0\" instead of positive values".to_string(),
                    wcag_criterion: "2.4.3",
                });
            }
        }
    }
}

fn check_rendered_landmarks(snapshot: &PageSnapshot, issues: &mut Vec<A11yIssue>) {
    let has_main = snapshot
        .landmarks
        .iter()
        .any(|l| l.role.eq_ignore_ascii_case("main"));
    if !has_main && snapshot.total_nodes > 5 {
        issues.push(A11yIssue {
            rule: A11yRule::SkipNavigation,
            severity: A11ySeverity::Warning,
            message: "Page should have main landmark (main or role=\"main\")".to_string(),
            element: "<body>".to_string(),
            line: 0,
            suggestion: "Add <main> or role=\"main\" for main content".to_string(),
            wcag_criterion: "2.4.1",
        });
    }

    for lm in &snapshot.landmarks {
        if lm.role.eq_ignore_ascii_case("navigation") && lm.label.is_none() {
            issues.push(A11yIssue {
                rule: A11yRule::SkipNavigation,
                severity: A11ySeverity::Info,
                message: "Navigation should have aria-label".to_string(),
                element: format!("<{}>", lm.role),
                line: 0,
                suggestion: "Add aria-label to distinguish multiple nav regions".to_string(),
                wcag_criterion: "2.4.1",
            });
        }
    }
}

fn check_rendered_tables(snapshot: &PageSnapshot, issues: &mut Vec<A11yIssue>) {
    for table in &snapshot.tables {
        if !table.has_headers {
            issues.push(A11yIssue {
                rule: A11yRule::TableHeaders,
                severity: A11ySeverity::Error,
                message: "Table has no th elements".to_string(),
                element: "<table>".to_string(),
                line: 0,
                suggestion: "Add <th> elements for table headers".to_string(),
                wcag_criterion: "1.3.1",
            });
        }
        if !table.header_scope && table.has_headers {
            issues.push(A11yIssue {
                rule: A11yRule::TableHeaders,
                severity: A11ySeverity::Warning,
                message: "th element should have scope attribute".to_string(),
                element: "<th>".to_string(),
                line: 0,
                suggestion: "Add scope=\"col\" or scope=\"row\" to th".to_string(),
                wcag_criterion: "1.3.1",
            });
        }
        if !table.has_caption && snapshot.tables.len() > 1 {
            issues.push(A11yIssue {
                rule: A11yRule::TableHeaders,
                severity: A11ySeverity::Info,
                message: "Data table should use caption for context".to_string(),
                element: "<table>".to_string(),
                line: 0,
                suggestion: "Add <caption> to describe the table".to_string(),
                wcag_criterion: "1.3.1",
            });
        }
    }
}

fn check_rendered_language(snapshot: &PageSnapshot, issues: &mut Vec<A11yIssue>) {
    match &snapshot.html_lang {
        None => {
            issues.push(A11yIssue {
                rule: A11yRule::LangAttribute,
                severity: A11ySeverity::Error,
                message: "html element should have lang attribute".to_string(),
                element: "<html>".to_string(),
                line: 0,
                suggestion: "Add lang=\"en\" (or appropriate language) to <html>".to_string(),
                wcag_criterion: "3.1.1",
            });
        }
        Some(lang) => {
            if !is_valid_bcp47_lang(lang) {
                issues.push(A11yIssue {
                    rule: A11yRule::LangAttribute,
                    severity: A11ySeverity::Warning,
                    message: "lang value should be a valid BCP 47 language tag".to_string(),
                    element: format!("<html lang=\"{}\">", lang),
                    line: 0,
                    suggestion: "Use a valid language code (e.g. en, en-US)".to_string(),
                    wcag_criterion: "3.1.1",
                });
            }
        }
    }
}

fn check_rendered_ids(snapshot: &PageSnapshot, issues: &mut Vec<A11yIssue>) {
    let mut seen: HashMap<&str, ()> = HashMap::new();
    for id in &snapshot.all_ids {
        if seen.contains_key(id.as_str()) {
            issues.push(A11yIssue {
                rule: A11yRule::UniqueIds,
                severity: A11ySeverity::Error,
                message: format!("Duplicate id: {}", id),
                element: format!("id=\"{}\"", id),
                line: 0,
                suggestion: "IDs must be unique within the page".to_string(),
                wcag_criterion: "4.1.1",
            });
        } else {
            seen.insert(id.as_str(), ());
        }
    }
}

fn check_rendered_autoplay(node: &RenderedNode, issues: &mut Vec<A11yIssue>) {
    if node.tag == "video" || node.tag == "audio" {
        let has_autoplay = node
            .attributes
            .get("autoplay")
            .map(|v| !v.is_empty())
            .unwrap_or(false);
        if has_autoplay {
            let muted = node
                .attributes
                .get("muted")
                .map(|v| !v.is_empty())
                .unwrap_or(false);
            if muted {
                issues.push(A11yIssue {
                    rule: A11yRule::NoAutoplay,
                    severity: A11ySeverity::Info,
                    message: "Media has autoplay (muted — less severe)".to_string(),
                    element: format!("<{}>", node.tag),
                    line: 0,
                    suggestion: "Ensure autoplay is necessary; provide pause control".to_string(),
                    wcag_criterion: "1.4.2",
                });
            } else {
                issues.push(A11yIssue {
                    rule: A11yRule::NoAutoplay,
                    severity: A11ySeverity::Warning,
                    message: "Media should not autoplay without user control".to_string(),
                    element: format!("<{}>", node.tag),
                    line: 0,
                    suggestion: "Remove autoplay or provide a clear way to pause/stop".to_string(),
                    wcag_criterion: "1.4.2",
                });
            }
        }
    }
    for child in &node.children {
        check_rendered_autoplay(child, issues);
    }
}

fn check_rendered_skip_nav(snapshot: &PageSnapshot, issues: &mut Vec<A11yIssue>) {
    let has_skip_link = snapshot.links.iter().any(|l| {
        let href = l.href.trim();
        let text = l.text.to_lowercase();
        href == "#main" || href == "#content" || text.contains("skip")
    });
    if !has_skip_link && snapshot.total_nodes > 10 {
        issues.push(A11yIssue {
            rule: A11yRule::SkipNavigation,
            severity: A11ySeverity::Info,
            message: "Consider adding skip navigation link".to_string(),
            element: "document".to_string(),
            line: 0,
            suggestion: "Add early link: <a href=\"#main\">Skip to main content</a>".to_string(),
            wcag_criterion: "2.4.1",
        });
    }
}

fn check_rendered_autocomplete(snapshot: &PageSnapshot, issues: &mut Vec<A11yIssue>) {
    for form in &snapshot.forms {
        for inp in &form.inputs {
            let itype = inp.input_type.to_lowercase();
            let name = inp.name.as_deref().unwrap_or("").to_lowercase();
            let has_autocomplete = inp.has_autocomplete;

            if itype == "email" && !has_autocomplete {
                issues.push(A11yIssue {
                    rule: A11yRule::AutocompleteAttribute,
                    severity: A11ySeverity::Info,
                    message: "Email input should have autocomplete=\"email\"".to_string(),
                    element: "<input type=\"email\">".to_string(),
                    line: 0,
                    suggestion: "Add autocomplete=\"email\" for login/registration forms".to_string(),
                    wcag_criterion: "1.3.5",
                });
            }
            if itype == "password" {
                let ok = inp
                    .autocomplete_value
                    .as_ref()
                    .map(|a| a == "current-password" || a == "new-password")
                    .unwrap_or(false);
                if !ok {
                    issues.push(A11yIssue {
                        rule: A11yRule::AutocompleteAttribute,
                        severity: A11ySeverity::Info,
                        message: "Password input should have autocomplete".to_string(),
                        element: "<input type=\"password\">".to_string(),
                        line: 0,
                        suggestion: "Add autocomplete=\"current-password\" or \"new-password\"".to_string(),
                        wcag_criterion: "1.3.5",
                    });
                }
            }
            if name.contains("username") && !has_autocomplete {
                issues.push(A11yIssue {
                    rule: A11yRule::AutocompleteAttribute,
                    severity: A11ySeverity::Info,
                    message: "Username input should have autocomplete=\"username\"".to_string(),
                    element: "<input>".to_string(),
                    line: 0,
                    suggestion: "Add autocomplete=\"username\"".to_string(),
                    wcag_criterion: "1.3.5",
                });
            }
        }
    }
}

fn check_rendered_aria_refs(
    node: &RenderedNode,
    snapshot: &PageSnapshot,
    issues: &mut Vec<A11yIssue>,
) {
    let id_set: std::collections::HashSet<&str> = snapshot.all_ids.iter().map(|s| s.as_str()).collect();

    fn walk(node: &RenderedNode, id_set: &std::collections::HashSet<&str>, issues: &mut Vec<A11yIssue>) {
        for attr in &["aria-labelledby", "aria-describedby"] {
            if let Some(refs) = node.attributes.get(*attr) {
                for id in refs.split_whitespace() {
                    if !id_set.contains(id) {
                        issues.push(A11yIssue {
                            rule: A11yRule::UniqueIds,
                            severity: A11ySeverity::Error,
                            message: format!("{} references non-existent id: {}", attr, id),
                            element: format!("<{}>", node.tag),
                            line: 0,
                            suggestion: "Ensure the referenced id exists in the document".to_string(),
                            wcag_criterion: "4.1.1",
                        });
                    }
                }
            }
        }
        if let Some(for_id) = node.attributes.get("for") {
            if !id_set.contains(for_id.as_str()) {
                issues.push(A11yIssue {
                    rule: A11yRule::UniqueIds,
                    severity: A11ySeverity::Error,
                    message: format!("for references non-existent id: {}", for_id),
                    element: format!("<{}>", node.tag),
                    line: 0,
                    suggestion: "Ensure the referenced id exists in the document".to_string(),
                    wcag_criterion: "4.1.1",
                });
            }
        }
        for child in &node.children {
            walk(child, id_set, issues);
        }
    }
    walk(node, &id_set, issues);
}

fn check_rendered_focus_order(snapshot: &PageSnapshot, issues: &mut Vec<A11yIssue>) {
    let has_positive_tabindex = snapshot
        .interactive_elements
        .iter()
        .any(|e| e.tab_index.map(|t| t > 0).unwrap_or(false));
    if has_positive_tabindex {
        issues.push(A11yIssue {
            rule: A11yRule::KeyboardAccessible,
            severity: A11ySeverity::Warning,
            message: "Page uses positive tabindex values which disrupts natural focus order".to_string(),
            element: "<body>".to_string(),
            line: 0,
            suggestion: "Remove positive tabindex values; use DOM order to control focus sequence".to_string(),
            wcag_criterion: "2.4.3",
        });
    }
}

// ---------------------------------------------------------------------------
// Static source-level checks
// ---------------------------------------------------------------------------

/// Run accessibility checks on HTML/JSX/TSX source.
pub fn check_accessibility(source: &str, lang: Language, file_path: &str) -> Vec<A11yIssue> {
    let mut issues = Vec::new();

    match lang {
        Language::TypeScript | Language::Tsx => {
            if let Some(roots) = parse_jsx_to_dom(source) {
                run_all_checks(&roots, source, file_path, &mut issues);
            }
        }
        Language::Html => {
            if let Some(roots) = parse_html_to_dom(source) {
                run_all_checks(&roots, source, file_path, &mut issues);
            }
        }
        Language::Python | Language::Rust | Language::Go | Language::Java | Language::C
        | Language::Cpp | Language::Php | Language::Ruby | Language::Kotlin | Language::Swift | Language::Scala => {
            // Non-HTML/JSX languages: no a11y checks
        }
    }

    issues
}

fn run_all_checks(roots: &[DomNode], source: &str, file_path: &str, issues: &mut Vec<A11yIssue>) {
    let synthetic = DomNode {
        tag: "root".to_string(),
        attributes: HashMap::new(),
        children: roots.to_vec(),
        text_content: String::new(),
        line: 1,
        source_snippet: String::new(),
    };
    run_all_checks_impl(&synthetic, source, file_path, issues);
}

fn run_all_checks_impl(dom: &DomNode, source: &str, _file_path: &str, issues: &mut Vec<A11yIssue>) {
    let flat: Vec<&DomNode> = dom.flatten();
    let all_ids: HashSet<String> = flat
        .iter()
        .filter_map(|n| n.get_attr("id").map(String::from))
        .collect();
    let wrapped_in_label = form_controls_wrapped_in_labels(dom);

    check_img_alt(dom, issues);
    check_aria_labels(dom, &all_ids, issues);
    check_heading_hierarchy(dom, issues);
    check_form_labels(dom, &wrapped_in_label, issues);
    check_button_text(dom, issues);
    check_link_text(dom, issues);
    check_color_contrast(dom, source, issues);
    check_keyboard_accessible(dom, issues);
    check_lang_attribute(dom, issues);
    check_table_headers(dom, issues);
    check_autocomplete(dom, issues);
    check_no_autoplay(dom, issues);
    check_skip_navigation(dom, issues);
    check_unique_ids(dom, &all_ids, issues);
    check_role_attributes(dom, &all_ids, issues);
}

// ---------------------------------------------------------------------------
// Parsing: HTML (tree-sitter-html)
// ---------------------------------------------------------------------------

fn parse_html_to_dom(source: &str) -> Option<Vec<DomNode>> {
    let mut parser = Parser::new();
    parser.set_language(&Language::Html.grammar()).ok()?;
    let tree = parser.parse(source, None)?;
    let mut roots = Vec::new();
    walk_html_document(tree.root_node(), source, &mut roots);
    Some(roots)
}

fn walk_html_document(node: Node, source: &str, out: &mut Vec<DomNode>) {
    let mut cursor = node.walk();
    for child in node.children(&mut cursor) {
        match child.kind() {
            "element" => {
                if let Some(n) = walk_html_element(&child, source) {
                    out.push(n);
                }
            }
            "script_element" | "style_element" => {}
            _ => {}
        }
    }
}

fn walk_html_element(node: &Node, source: &str) -> Option<DomNode> {
    let mut cursor = node.walk();
    let mut tag = String::new();
    let mut attrs: HashMap<String, String> = HashMap::new();
    let mut children: Vec<DomNode> = Vec::new();
    let mut text_content = String::new();
    let line = node.start_position().row as u32 + 1;
    let snippet = node.utf8_text(source.as_bytes()).unwrap_or("").to_string();

    for child in node.children(&mut cursor) {
        match child.kind() {
            "start_tag" => {
                let (t, a) = extract_html_tag_and_attrs(&child, source);
                tag = t;
                attrs = a;
            }
            "self_closing_tag" => {
                let (t, a) = extract_html_self_closing_tag(&child, source);
                tag = t;
                attrs = a;
            }
            "element" => {
                if let Some(n) = walk_html_element(&child, source) {
                    children.push(n);
                }
            }
            "text" => {
                text_content.push_str(child.utf8_text(source.as_bytes()).unwrap_or("").trim());
            }
            _ => {}
        }
    }

    if tag.is_empty() {
        return None;
    }

    let mut dom = DomNode::new(tag.to_lowercase(), line, snippet);
    dom.attributes = attrs;
    dom.children = children;
    dom.text_content = text_content;
    Some(dom)
}

fn extract_html_tag_and_attrs(node: &Node, source: &str) -> (String, HashMap<String, String>) {
    let mut tag = String::new();
    let mut attrs = HashMap::new();
    let mut cursor = node.walk();
    for child in node.children(&mut cursor) {
        match child.kind() {
            "tag_name" => tag = child.utf8_text(source.as_bytes()).unwrap_or("").to_lowercase(),
            "attribute" => {
                if let Some((k, v)) = extract_html_attribute(&child, source) {
                    attrs.insert(k, v);
                }
            }
            _ => {}
        }
    }
    (tag, attrs)
}

fn extract_html_self_closing_tag(node: &Node, source: &str) -> (String, HashMap<String, String>) {
    let mut tag = String::new();
    let mut attrs = HashMap::new();
    let mut cursor = node.walk();
    for child in node.children(&mut cursor) {
        match child.kind() {
            "tag_name" => tag = child.utf8_text(source.as_bytes()).unwrap_or("").to_lowercase(),
            "attribute" => {
                if let Some((k, v)) = extract_html_attribute(&child, source) {
                    attrs.insert(k, v);
                }
            }
            _ => {}
        }
    }
    (tag, attrs)
}

fn extract_html_attribute(node: &Node, source: &str) -> Option<(String, String)> {
    let mut name = String::new();
    let mut value = String::new();
    let mut cursor = node.walk();
    for child in node.children(&mut cursor) {
        match child.kind() {
            "attribute_name" => name = child.utf8_text(source.as_bytes()).unwrap_or("").to_lowercase(),
            "quoted_attribute_value" | "attribute_value" => {
                let raw = child.utf8_text(source.as_bytes()).unwrap_or("");
                value = raw.trim_matches(|c| c == '"' || c == '\'').to_string();
            }
            _ => {}
        }
    }
    if name.is_empty() {
        return None;
    }
    Some((name, value))
}

// ---------------------------------------------------------------------------
// Parsing: JSX/TSX (tree-sitter-typescript)
// ---------------------------------------------------------------------------

fn parse_jsx_to_dom(source: &str) -> Option<Vec<DomNode>> {
    let mut parser = Parser::new();
    parser.set_language(&Language::Tsx.grammar()).ok()?;
    let tree = parser.parse(source, None)?;
    let mut roots = Vec::new();
    walk_jsx_root(tree.root_node(), source, &mut roots);
    Some(roots)
}

fn walk_jsx_root(node: Node, source: &str, out: &mut Vec<DomNode>) {
    let mut cursor = node.walk();
    for child in node.children(&mut cursor) {
        match child.kind() {
            "jsx_element" => {
                if let Some(n) = walk_jsx_element(&child, source) {
                    out.push(n);
                }
            }
            "jsx_self_closing_element" => {
                if let Some(n) = walk_jsx_self_closing(&child, source) {
                    out.push(n);
                }
            }
            "return_statement" | "arrow_function" | "function_declaration" | "call_expression"
            | "program" | "statement_block" | "expression_statement" | "parenthesized_expression" => {
                walk_jsx_root(child, source, out);
            }
            _ => {}
        }
    }
}

fn walk_jsx_element(node: &Node, source: &str) -> Option<DomNode> {
    let open_tag = node.child_by_field_name("open_tag")?;
    let open = if open_tag.kind() == "jsx_opening_element" {
        open_tag
    } else {
        open_tag.child(0)?
    };
    let (tag, attrs) = extract_jsx_opening_element(&open, source);
    let line = node.start_position().row as u32 + 1;
    let snippet = node.utf8_text(source.as_bytes()).unwrap_or("").to_string();

    let mut dom = DomNode::new(tag.to_lowercase(), line, snippet);
    dom.attributes = attrs;

    let mut cursor = node.walk();
    for child in node.children(&mut cursor) {
        match child.kind() {
            "jsx_element" => {
                if let Some(n) = walk_jsx_element(&child, source) {
                    dom.children.push(n);
                }
            }
            "jsx_self_closing_element" => {
                if let Some(n) = walk_jsx_self_closing(&child, source) {
                    dom.children.push(n);
                }
            }
            "jsx_text" => {
                dom.text_content
                    .push_str(child.utf8_text(source.as_bytes()).unwrap_or("").trim());
            }
            "jsx_expression" => {}
            _ => {}
        }
    }
    Some(dom)
}

fn walk_jsx_self_closing(node: &Node, source: &str) -> Option<DomNode> {
    let (tag, attrs) = extract_jsx_self_closing(node, source);
    let line = node.start_position().row as u32 + 1;
    let snippet = node.utf8_text(source.as_bytes()).unwrap_or("").to_string();
    let mut dom = DomNode::new(tag.to_lowercase(), line, snippet);
    dom.attributes = attrs;
    Some(dom)
}

fn extract_jsx_opening_element(node: &Node, source: &str) -> (String, HashMap<String, String>) {
    let mut tag = String::new();
    let mut attrs = HashMap::new();
    if let Some(name_node) = node.child_by_field_name("name") {
        tag = get_jsx_name_text(&name_node, source);
    }
    let mut cursor = node.walk();
    for child in node.children(&mut cursor) {
        if child.kind() == "jsx_attribute" {
            if let Some((k, v)) = extract_jsx_attribute(&child, source) {
                attrs.insert(k, v);
            }
        }
    }
    (tag, attrs)
}

fn extract_jsx_self_closing(node: &Node, source: &str) -> (String, HashMap<String, String>) {
    let mut tag = String::new();
    let mut attrs = HashMap::new();
    if let Some(name_node) = node.child_by_field_name("name") {
        tag = get_jsx_name_text(&name_node, source);
    }
    let mut cursor = node.walk();
    for child in node.children(&mut cursor) {
        if child.kind() == "jsx_attribute" {
            if let Some((k, v)) = extract_jsx_attribute(&child, source) {
                attrs.insert(k, v);
            }
        }
    }
    (tag, attrs)
}

fn get_jsx_name_text(node: &Node, source: &str) -> String {
    let mut cursor = node.walk();
    for child in node.children(&mut cursor) {
        if child.kind() == "identifier" || child.kind() == "property_identifier" {
            return child.utf8_text(source.as_bytes()).unwrap_or("").to_string();
        }
        if child.kind() == "jsx_namespace_name" {
            return child.utf8_text(source.as_bytes()).unwrap_or("").to_string();
        }
    }
    node.utf8_text(source.as_bytes()).unwrap_or("").to_string()
}

fn extract_jsx_attribute(node: &Node, source: &str) -> Option<(String, String)> {
    let mut name = String::new();
    let mut value = String::new();
    let mut cursor = node.walk();
    for child in node.children(&mut cursor) {
        match child.kind() {
            "property_identifier" => name = child.utf8_text(source.as_bytes()).unwrap_or("").to_lowercase(),
            "string" => {
                let raw = child.utf8_text(source.as_bytes()).unwrap_or("");
                value = raw.trim_matches(|c| c == '"' || c == '\'').to_string();
            }
            _ => {}
        }
    }
    if name.is_empty() {
        return None;
    }
    Some((name, value))
}

// ---------------------------------------------------------------------------
// Rule 1: ImgAltText (WCAG 1.1.1)
// ---------------------------------------------------------------------------

fn check_img_alt(dom: &DomNode, issues: &mut Vec<A11yIssue>) {
    for node in dom.flatten() {
        if node.tag != "img" {
            continue;
        }
        match node.get_attr("alt") {
            None => {
                issues.push(A11yIssue {
                    rule: A11yRule::ImgAltText,
                    severity: A11ySeverity::Error,
                    message: "Image missing alt attribute".to_string(),
                    element: node.source_snippet.clone(),
                    line: node.line,
                    suggestion: "Add alt=\"description of image\" to convey meaning to screen readers".to_string(),
                    wcag_criterion: "1.1.1",
                });
            }
            Some(alt) if alt.is_empty() => {
                let role = node.get_attr("role").unwrap_or("");
                if role == "presentation" || role == "none" || role == "decorative" {
                    // OK for decorative
                } else {
                    issues.push(A11yIssue {
                        rule: A11yRule::ImgAltText,
                        severity: A11ySeverity::Warning,
                        message: "Image has empty alt attribute".to_string(),
                        element: node.source_snippet.clone(),
                        line: node.line,
                        suggestion: "Use alt=\"\" only for decorative images; add role=\"presentation\" or provide descriptive alt".to_string(),
                        wcag_criterion: "1.1.1",
                    });
                }
            }
            Some(alt) => {
                if looks_like_filename(alt) {
                    issues.push(A11yIssue {
                        rule: A11yRule::ImgAltText,
                        severity: A11ySeverity::Warning,
                        message: format!("Image alt text appears to be a filename: \"{}\"", alt),
                        element: node.source_snippet.clone(),
                        line: node.line,
                        suggestion: "Use descriptive alt text, not the file name".to_string(),
                        wcag_criterion: "1.1.1",
                    });
                }
            }
        }
    }
}

fn looks_like_filename(s: &str) -> bool {
    s.contains('.')
        && {
            let lower = s.to_lowercase();
            lower.ends_with(".png")
                || lower.ends_with(".jpg")
                || lower.ends_with(".jpeg")
                || lower.ends_with(".gif")
                || lower.ends_with(".svg")
                || lower.ends_with(".webp")
        }
}

// ---------------------------------------------------------------------------
// Rule 2: AriaLabels (WCAG 4.1.2)
// ---------------------------------------------------------------------------

const INTERACTIVE_TAGS: &[&str] = &["button", "a", "input", "select", "textarea"];

fn check_aria_labels(dom: &DomNode, all_ids: &HashSet<String>, issues: &mut Vec<A11yIssue>) {
    for node in dom.flatten() {
        if !INTERACTIVE_TAGS.contains(&node.tag.as_str()) {
            continue;
        }
        let has_visible_text = !node.full_text().trim().is_empty();
        let has_aria_label = node.has_attr("aria-label");
        let has_aria_labelledby = node.has_attr("aria-labelledby");
        if has_visible_text || has_aria_label {
            continue;
        }
        if has_aria_labelledby {
            if let Some(refs) = node.get_attr("aria-labelledby") {
                if refs.split_whitespace().all(|id| all_ids.contains(id)) {
                    continue;
                }
            }
        }
        issues.push(A11yIssue {
            rule: A11yRule::AriaLabels,
            severity: A11ySeverity::Error,
            message: "Interactive element has no accessible name".to_string(),
            element: node.source_snippet.clone(),
            line: node.line,
            suggestion: "Add visible text, aria-label, or aria-labelledby".to_string(),
            wcag_criterion: "4.1.2",
        });
    }
}

// ---------------------------------------------------------------------------
// Rule 3: HeadingHierarchy (WCAG 1.3.1)
// ---------------------------------------------------------------------------

fn check_heading_hierarchy(dom: &DomNode, issues: &mut Vec<A11yIssue>) {
    let headings: Vec<(u32, u32, &DomNode)> = dom
        .flatten()
        .iter()
        .filter_map(|n| {
            if n.tag.starts_with('h') && n.tag.len() == 2 {
                let c = n.tag.chars().nth(1)?;
                if c.is_ascii_digit() {
                    let level = c.to_digit(10)?;
                    if (1..=6).contains(&level) {
                        return Some((n.line, level, *n));
                    }
                }
            }
            None
        })
        .collect();

    let mut prev_level: u32 = 0;
    for (line, level, node) in &headings {
        if *level > prev_level + 1 && prev_level > 0 {
            issues.push(A11yIssue {
                rule: A11yRule::HeadingHierarchy,
                severity: A11ySeverity::Warning,
                message: format!("Heading level skipped: h{} after h{}", level, prev_level),
                element: node.source_snippet.clone(),
                line: *line,
                suggestion: "Use sequential heading levels (h1, h2, h3...) without skipping".to_string(),
                wcag_criterion: "1.3.1",
            });
        }
        prev_level = *level;
    }

    let h1_count = headings.iter().filter(|(_, l, _)| *l == 1).count();
    if h1_count > 1 {
        if let Some((line, _, node)) = headings.iter().find(|(_, l, _)| *l == 1) {
            issues.push(A11yIssue {
                rule: A11yRule::HeadingHierarchy,
                severity: A11ySeverity::Warning,
                message: format!("Multiple h1 elements found ({} total)", h1_count),
                element: node.source_snippet.clone(),
                line: *line,
                suggestion: "Use exactly one h1 per page".to_string(),
                wcag_criterion: "1.3.1",
            });
        }
    }

    if !headings.is_empty() {
        let first_level = headings[0].1;
        if first_level != 1 {
            let (line, _, node) = &headings[0];
            issues.push(A11yIssue {
                rule: A11yRule::HeadingHierarchy,
                severity: A11ySeverity::Warning,
                message: format!("First heading should be h1, found h{}", first_level),
                element: node.source_snippet.clone(),
                line: *line,
                suggestion: "Start with h1 for the main page title".to_string(),
                wcag_criterion: "1.3.1",
            });
        }
    }
}

// ---------------------------------------------------------------------------
// Rule 4: FormLabels (WCAG 1.3.1)
// ---------------------------------------------------------------------------

fn form_controls_wrapped_in_labels(dom: &DomNode) -> HashSet<(u32, String)> {
    let mut wrapped = HashSet::new();
    fn walk(node: &DomNode, inside_label: bool, wrapped: &mut HashSet<(u32, String)>) {
        if node.tag == "label" {
            for child in &node.children {
                walk(child, true, wrapped);
            }
            return;
        }
        if (node.tag == "input" || node.tag == "select" || node.tag == "textarea") && inside_label {
            wrapped.insert((node.line, node.source_snippet.clone()));
        }
        for child in &node.children {
            walk(child, inside_label, wrapped);
        }
    }
    walk(dom, false, &mut wrapped);
    wrapped
}

fn check_form_labels(
    dom: &DomNode,
    wrapped_in_label: &HashSet<(u32, String)>,
    issues: &mut Vec<A11yIssue>,
) {
    let flat = dom.flatten();
    let labels_by_for: HashMap<String, Vec<&DomNode>> = flat
        .iter()
        .filter(|n| n.tag == "label")
        .filter_map(|n| n.get_attr("for").map(|id| (id.to_string(), *n)))
        .fold(HashMap::new(), |mut m, (id, n)| {
            m.entry(id).or_default().push(n);
            m
        });

    for node in flat {
        if node.tag != "input" && node.tag != "select" && node.tag != "textarea" {
            continue;
        }
        let has_aria_label = node.has_attr("aria-label");
        let has_aria_labelledby = node.has_attr("aria-labelledby");
        let id = node.get_attr("id");
        let has_label_for = id.map(|id| labels_by_for.contains_key(id)).unwrap_or(false);
        let wrapped = wrapped_in_label.contains(&(node.line, node.source_snippet.clone()));

        if has_aria_label || has_aria_labelledby || has_label_for || wrapped {
            continue;
        }

        issues.push(A11yIssue {
            rule: A11yRule::FormLabels,
            severity: A11ySeverity::Error,
            message: "Form control missing label association".to_string(),
            element: node.source_snippet.clone(),
            line: node.line,
            suggestion: "Add id to input and <label for=\"id\">, use aria-label, or wrap in <label>".to_string(),
            wcag_criterion: "1.3.1",
        });
    }
}

// ---------------------------------------------------------------------------
// Rule 5: ButtonText (WCAG 2.4.6)
// ---------------------------------------------------------------------------

fn check_button_text(dom: &DomNode, issues: &mut Vec<A11yIssue>) {
    for node in dom.flatten() {
        if node.tag != "button" {
            continue;
        }
        let has_text = !node.full_text().trim().is_empty();
        let has_aria_label = node.has_attr("aria-label");
        let only_img_with_alt = node.children.len() == 1
            && node.children[0].tag == "img"
            && node.children[0]
                .get_attr("alt")
                .map(|a| !a.is_empty())
                .unwrap_or(false);
        if has_text || has_aria_label || only_img_with_alt {
            continue;
        }
        issues.push(A11yIssue {
            rule: A11yRule::ButtonText,
            severity: A11ySeverity::Error,
            message: "Button must have text content or aria-label".to_string(),
            element: node.source_snippet.clone(),
            line: node.line,
            suggestion: "Add visible text or aria-label to the button".to_string(),
            wcag_criterion: "2.4.6",
        });
    }
}

// ---------------------------------------------------------------------------
// Rule 6: LinkText (WCAG 2.4.4)
// ---------------------------------------------------------------------------

const BAD_LINK_TEXTS: &[&str] = &["click here", "here", "read more", "link", "more"];

fn check_link_text(dom: &DomNode, issues: &mut Vec<A11yIssue>) {
    for node in dom.flatten() {
        if node.tag != "a" {
            continue;
        }
        let text = node.full_text().trim().to_lowercase();
        let has_aria_label = node.has_attr("aria-label");
        if has_aria_label {
            continue;
        }
        let href = node.get_attr("href").unwrap_or("");
        let is_url_as_text = (href.starts_with("http") || href.starts_with("www"))
            && text.eq_ignore_ascii_case(href);
        if text.is_empty() {
            issues.push(A11yIssue {
                rule: A11yRule::LinkText,
                severity: A11ySeverity::Error,
                message: "Link has no text content".to_string(),
                element: node.source_snippet.clone(),
                line: node.line,
                suggestion: "Add descriptive link text or aria-label".to_string(),
                wcag_criterion: "2.4.4",
            });
        } else if BAD_LINK_TEXTS
            .iter()
            .any(|bad| text == *bad || text.starts_with(&format!("{} ", bad)))
        {
            issues.push(A11yIssue {
                rule: A11yRule::LinkText,
                severity: A11ySeverity::Warning,
                message: "Link text should be descriptive, not generic".to_string(),
                element: node.source_snippet.clone(),
                line: node.line,
                suggestion: "Use descriptive link text that makes sense out of context".to_string(),
                wcag_criterion: "2.4.4",
            });
        } else if is_url_as_text {
            issues.push(A11yIssue {
                rule: A11yRule::LinkText,
                severity: A11ySeverity::Warning,
                message: "Link text should not be just the URL".to_string(),
                element: node.source_snippet.clone(),
                line: node.line,
                suggestion: "Use descriptive link text instead of the URL".to_string(),
                wcag_criterion: "2.4.4",
            });
        }
    }
}

// ---------------------------------------------------------------------------
// Rule 7: ColorContrast (WCAG 1.4.3)
// ---------------------------------------------------------------------------

fn check_color_contrast(dom: &DomNode, _source: &str, issues: &mut Vec<A11yIssue>) {
    for node in dom.flatten() {
        let style = match node.get_attr("style") {
            Some(s) => s,
            None => continue,
        };
        let (fg, bg, is_large_text) = parse_inline_style_colors(style);
        let (fg, bg) = match (fg, bg) {
            (Some(f), Some(b)) => (f, b),
            _ => continue,
        };
        let l1 = relative_luminance(fg.0, fg.1, fg.2);
        let l2 = relative_luminance(bg.0, bg.1, bg.2);
        let ratio = contrast_ratio(l1, l2);
        let required = if is_large_text { 3.0 } else { 4.5 };
        if ratio < required {
            issues.push(A11yIssue {
                rule: A11yRule::ColorContrast,
                severity: A11ySeverity::Warning,
                message: format!(
                    "Color contrast ratio {:.1}:1 is below {}:1 for {} text",
                    ratio,
                    required,
                    if is_large_text { "large" } else { "normal" }
                ),
                element: node.source_snippet.clone(),
                line: node.line,
                suggestion: "Increase contrast between text and background (WCAG AA: 4.5:1 normal, 3:1 large)".to_string(),
                wcag_criterion: "1.4.3",
            });
        }
    }
}

fn parse_inline_style_colors(
    style: &str,
) -> (Option<(f64, f64, f64)>, Option<(f64, f64, f64)>, bool) {
    let mut color = None;
    let mut background_color = None;
    let mut font_size_px = None;
    let mut font_weight = None;
    for part in style.split(';') {
        let part = part.trim();
        if let Some((k, v)) = part.split_once(':') {
            let k = k.trim().to_lowercase();
            let v = v.trim();
            match k.as_str() {
                "color" => color = parse_color(v),
                "background-color" | "background" => background_color = parse_color(v),
                "font-size" => font_size_px = parse_font_size_px(v),
                "font-weight" => font_weight = Some(v.to_lowercase()),
                _ => {}
            }
        }
    }
    let is_large_text = is_large_text_from_style(font_size_px, font_weight.as_deref());
    (color, background_color, is_large_text)
}

fn parse_font_size_px(s: &str) -> Option<f64> {
    let s = s.trim().to_lowercase();
    if s.ends_with("px") {
        s.trim_end_matches("px").trim().parse().ok()
    } else if s.ends_with("pt") {
        s.trim_end_matches("pt")
            .trim()
            .parse::<f64>()
            .ok()
            .map(|pt| pt * 96.0 / 72.0)
    } else if s.ends_with("rem") {
        s.trim_end_matches("rem")
            .trim()
            .parse::<f64>()
            .ok()
            .map(|rem| rem * 16.0)
    } else if s == "large" || s == "x-large" || s == "xx-large" {
        Some(18.0)
    } else {
        None
    }
}

fn is_large_text_from_style(font_size_px: Option<f64>, font_weight: Option<&str>) -> bool {
    let bold = font_weight.map(|w| w == "bold" || w == "700" || w == "800" || w == "900").unwrap_or(false);
    match font_size_px {
        Some(px) if px >= 18.0 => true,
        Some(px) if px >= 14.0 && bold => true,
        _ => false,
    }
}

fn parse_color(s: &str) -> Option<(f64, f64, f64)> {
    let s = s.trim();
    if s.starts_with('#') {
        parse_hex_color(s)
    } else if s.starts_with("rgb") {
        parse_rgb_color(s)
    } else {
        parse_named_color(s)
    }
}

fn parse_hex_color(s: &str) -> Option<(f64, f64, f64)> {
    let s = s.trim_start_matches('#').trim();
    let (r, g, b) = if s.len() == 3 {
        let r = u8::from_str_radix(&s[0..1].repeat(2), 16).ok()?;
        let g = u8::from_str_radix(&s[1..2].repeat(2), 16).ok()?;
        let b = u8::from_str_radix(&s[2..3].repeat(2), 16).ok()?;
        (r, g, b)
    } else if s.len() == 6 {
        let r = u8::from_str_radix(&s[0..2], 16).ok()?;
        let g = u8::from_str_radix(&s[2..4], 16).ok()?;
        let b = u8::from_str_radix(&s[4..6], 16).ok()?;
        (r, g, b)
    } else {
        return None;
    };
    Some((r as f64 / 255.0, g as f64 / 255.0, b as f64 / 255.0))
}

fn parse_rgb_color(s: &str) -> Option<(f64, f64, f64)> {
    let s = s
        .trim_start_matches("rgb")
        .trim_matches(|c| c == '(' || c == ')' || c == ' ');
    let parts: Vec<&str> = s.split(',').map(|p| p.trim()).collect();
    if parts.len() != 3 {
        return None;
    }
    let r = parts[0].parse::<f64>().ok()? / 255.0;
    let g = parts[1].parse::<f64>().ok()? / 255.0;
    let b = parts[2].parse::<f64>().ok()? / 255.0;
    Some((r.min(1.0), g.min(1.0), b.min(1.0)))
}

fn parse_named_color(s: &str) -> Option<(f64, f64, f64)> {
    let (r, g, b) = match s.to_lowercase().as_str() {
        "white" => (255, 255, 255),
        "black" => (0, 0, 0),
        "red" => (255, 0, 0),
        "lime" => (0, 255, 0),
        "blue" => (0, 0, 255),
        "yellow" => (255, 255, 0),
        "cyan" => (0, 255, 255),
        "magenta" => (255, 0, 255),
        "silver" => (192, 192, 192),
        "gray" | "grey" => (128, 128, 128),
        "maroon" => (128, 0, 0),
        "green" => (0, 128, 0),
        "navy" => (0, 0, 128),
        "olive" => (128, 128, 0),
        "purple" => (128, 0, 128),
        "teal" => (0, 128, 128),
        "orange" => (255, 165, 0),
        _ => return None,
    };
    Some((r as f64 / 255.0, g as f64 / 255.0, b as f64 / 255.0))
}

fn relative_luminance(r: f64, g: f64, b: f64) -> f64 {
    let to_linear = |c: f64| {
        if c <= 0.04045 {
            c / 12.92
        } else {
            ((c + 0.055) / 1.055).powf(2.4)
        }
    };
    0.2126 * to_linear(r) + 0.7152 * to_linear(g) + 0.0722 * to_linear(b)
}

fn contrast_ratio(l1: f64, l2: f64) -> f64 {
    let (lighter, darker) = if l1 > l2 { (l1, l2) } else { (l2, l1) };
    (lighter + 0.05) / (darker + 0.05)
}

// ---------------------------------------------------------------------------
// Rule 8: KeyboardAccessible (WCAG 2.1.1)
// ---------------------------------------------------------------------------

fn check_keyboard_accessible(dom: &DomNode, issues: &mut Vec<A11yIssue>) {
    for node in dom.flatten() {
        let has_click = node.has_attr("onclick") || node.has_attr("onClick");
        if !has_click {
            continue;
        }
        if node.tag == "button" || node.tag == "a" {
            continue;
        }
        let has_tabindex = node.has_attr("tabindex") || node.has_attr("tabIndex");
        let has_role = node.has_attr("role");
        if !has_tabindex || !has_role {
            issues.push(A11yIssue {
                rule: A11yRule::KeyboardAccessible,
                severity: A11ySeverity::Error,
                message: "Non-interactive element with click handler is not keyboard accessible".to_string(),
                element: node.source_snippet.clone(),
                line: node.line,
                suggestion: "Add tabindex=\"0\" and role=\"button\" (or appropriate role) for keyboard access".to_string(),
                wcag_criterion: "2.1.1",
            });
        }
        if let Some(ti) = node.get_attr("tabindex").or_else(|| node.get_attr("tabIndex")) {
            if ti.parse::<i32>().unwrap_or(0) > 0 {
                issues.push(A11yIssue {
                    rule: A11yRule::KeyboardAccessible,
                    severity: A11ySeverity::Warning,
                    message: "Positive tabindex disrupts natural tab order".to_string(),
                    element: node.source_snippet.clone(),
                    line: node.line,
                    suggestion: "Use tabindex=\"0\" instead of positive values".to_string(),
                    wcag_criterion: "2.1.1",
                });
            }
        }
    }
}

// ---------------------------------------------------------------------------
// Rule 9: LangAttribute (WCAG 3.1.1)
// ---------------------------------------------------------------------------

fn check_lang_attribute(dom: &DomNode, issues: &mut Vec<A11yIssue>) {
    let html_nodes: Vec<&DomNode> = dom.flatten().into_iter().filter(|n| n.tag == "html").collect();
    for node in html_nodes {
        if !node.has_attr("lang") {
            issues.push(A11yIssue {
                rule: A11yRule::LangAttribute,
                severity: A11ySeverity::Error,
                message: "html element should have lang attribute".to_string(),
                element: node.source_snippet.clone(),
                line: node.line,
                suggestion: "Add lang=\"en\" (or appropriate language) to <html>".to_string(),
                wcag_criterion: "3.1.1",
            });
        } else if let Some(lang) = node.get_attr("lang") {
            if !is_valid_bcp47_lang(lang) {
                issues.push(A11yIssue {
                    rule: A11yRule::LangAttribute,
                    severity: A11ySeverity::Warning,
                    message: "lang value should be a valid BCP 47 language tag".to_string(),
                    element: node.source_snippet.clone(),
                    line: node.line,
                    suggestion: "Use a valid language code (e.g. en, en-US)".to_string(),
                    wcag_criterion: "3.1.1",
                });
            }
        }
    }
}

fn is_valid_bcp47_lang(s: &str) -> bool {
    let s = s.trim();
    if s.len() < 2 || s.len() > 10 {
        return false;
    }
    let parts: Vec<&str> = s.split('-').collect();
    let primary = parts[0];
    primary.len() >= 2
        && primary.len() <= 3
        && primary.chars().all(|c| c.is_ascii_alphabetic())
}

// ---------------------------------------------------------------------------
// Rule 10: TableHeaders (WCAG 1.3.1)
// ---------------------------------------------------------------------------

fn check_table_headers(dom: &DomNode, issues: &mut Vec<A11yIssue>) {
    let flat = dom.flatten();
    let tables: Vec<&DomNode> = flat.iter().filter(|n| n.tag == "table").copied().collect();
    for table in tables {
        let has_th = table.flatten().iter().any(|n| n.tag == "th");
        if !has_th {
            issues.push(A11yIssue {
                rule: A11yRule::TableHeaders,
                severity: A11ySeverity::Error,
                message: "Table has no th elements".to_string(),
                element: table.source_snippet.clone(),
                line: table.line,
                suggestion: "Add <th> elements for table headers".to_string(),
                wcag_criterion: "1.3.1",
            });
        }
        for node in table.flatten() {
            if node.tag == "th" && !node.has_attr("scope") {
                issues.push(A11yIssue {
                    rule: A11yRule::TableHeaders,
                    severity: A11ySeverity::Warning,
                    message: "th element should have scope attribute".to_string(),
                    element: node.source_snippet.clone(),
                    line: node.line,
                    suggestion: "Add scope=\"col\" or scope=\"row\" to th".to_string(),
                    wcag_criterion: "1.3.1",
                });
            }
        }
        let has_caption = table.children.iter().any(|n| n.tag == "caption");
        if !has_caption && table.flatten().len() > 5 {
            issues.push(A11yIssue {
                rule: A11yRule::TableHeaders,
                severity: A11ySeverity::Info,
                message: "Data table should use caption for context".to_string(),
                element: table.source_snippet.clone(),
                line: table.line,
                suggestion: "Add <caption> to describe the table".to_string(),
                wcag_criterion: "1.3.1",
            });
        }
    }
}

// ---------------------------------------------------------------------------
// Rule 11: AutocompleteAttribute (WCAG 1.3.5)
// ---------------------------------------------------------------------------

fn check_autocomplete(dom: &DomNode, issues: &mut Vec<A11yIssue>) {
    for node in dom.flatten() {
        if node.tag != "input" {
            continue;
        }
        let input_type = node.get_attr("type").unwrap_or("text");
        let name = node.get_attr("name").unwrap_or("");
        let autocomplete = node.get_attr("autocomplete");

        if input_type == "email" && autocomplete != Some("email") {
            issues.push(A11yIssue {
                rule: A11yRule::AutocompleteAttribute,
                severity: A11ySeverity::Info,
                message: "Email input should have autocomplete=\"email\"".to_string(),
                element: node.source_snippet.clone(),
                line: node.line,
                suggestion: "Add autocomplete=\"email\" for login/registration forms".to_string(),
                wcag_criterion: "1.3.5",
            });
        }
        if input_type == "password" {
            let expected = ["current-password", "new-password"];
            if !autocomplete.map(|a| expected.contains(&a)).unwrap_or(false) {
                issues.push(A11yIssue {
                    rule: A11yRule::AutocompleteAttribute,
                    severity: A11ySeverity::Info,
                    message: "Password input should have autocomplete".to_string(),
                    element: node.source_snippet.clone(),
                    line: node.line,
                    suggestion: "Add autocomplete=\"current-password\" or \"new-password\"".to_string(),
                    wcag_criterion: "1.3.5",
                });
            }
        }
        if name.to_lowercase().contains("username") && autocomplete != Some("username") {
            issues.push(A11yIssue {
                rule: A11yRule::AutocompleteAttribute,
                severity: A11ySeverity::Info,
                message: "Username input should have autocomplete=\"username\"".to_string(),
                element: node.source_snippet.clone(),
                line: node.line,
                suggestion: "Add autocomplete=\"username\"".to_string(),
                wcag_criterion: "1.3.5",
            });
        }
    }
}

// ---------------------------------------------------------------------------
// Rule 12: NoAutoplay (WCAG 1.4.2)
// ---------------------------------------------------------------------------

fn check_no_autoplay(dom: &DomNode, issues: &mut Vec<A11yIssue>) {
    for node in dom.flatten() {
        if node.tag != "video" && node.tag != "audio" {
            continue;
        }
        if !node.has_attr("autoplay") {
            continue;
        }
        let muted = node.has_attr("muted");
        if muted {
            issues.push(A11yIssue {
                rule: A11yRule::NoAutoplay,
                severity: A11ySeverity::Info,
                message: "Media has autoplay (muted — less severe)".to_string(),
                element: node.source_snippet.clone(),
                line: node.line,
                suggestion: "Ensure autoplay is necessary; provide pause control".to_string(),
                wcag_criterion: "1.4.2",
            });
        } else {
            issues.push(A11yIssue {
                rule: A11yRule::NoAutoplay,
                severity: A11ySeverity::Warning,
                message: "Media should not autoplay without user control".to_string(),
                element: node.source_snippet.clone(),
                line: node.line,
                suggestion: "Remove autoplay or provide a clear way to pause/stop".to_string(),
                wcag_criterion: "1.4.2",
            });
        }
    }
}

// ---------------------------------------------------------------------------
// Rule 13: SkipNavigation (WCAG 2.4.1)
// ---------------------------------------------------------------------------

fn check_skip_navigation(dom: &DomNode, issues: &mut Vec<A11yIssue>) {
    let flat = dom.flatten();
    let has_main = flat
        .iter()
        .any(|n| n.tag == "main" || n.get_attr("role") == Some("main"));
    let has_skip_link = flat.iter().any(|n| {
        if n.tag != "a" {
            return false;
        }
        let href = n.get_attr("href").unwrap_or("");
        let text = n.full_text().to_lowercase();
        href == "#main" || href == "#content" || text.contains("skip")
    });
    let _has_nav = flat
        .iter()
        .any(|n| n.tag == "nav" || n.get_attr("role") == Some("navigation"));

    if !has_main {
        if let Some(first) = flat.iter().find(|n| n.tag == "body" || n.tag == "div") {
            issues.push(A11yIssue {
                rule: A11yRule::SkipNavigation,
                severity: A11ySeverity::Warning,
                message: "Page should have main landmark (main or role=\"main\")".to_string(),
                element: first.source_snippet.clone(),
                line: first.line,
                suggestion: "Add <main> or role=\"main\" for main content".to_string(),
                wcag_criterion: "2.4.1",
            });
        }
    }
    if !has_skip_link && flat.len() > 10 {
        issues.push(A11yIssue {
            rule: A11yRule::SkipNavigation,
            severity: A11ySeverity::Info,
            message: "Consider adding skip navigation link".to_string(),
            element: "document".to_string(),
            line: 1,
            suggestion: "Add early link: <a href=\"#main\">Skip to main content</a>".to_string(),
            wcag_criterion: "2.4.1",
        });
    }
    for node in flat {
        if (node.tag == "nav" || node.get_attr("role") == Some("navigation"))
            && !node.has_attr("aria-label")
        {
            issues.push(A11yIssue {
                rule: A11yRule::SkipNavigation,
                severity: A11ySeverity::Info,
                message: "Navigation should have aria-label".to_string(),
                element: node.source_snippet.clone(),
                line: node.line,
                suggestion: "Add aria-label to distinguish multiple nav regions".to_string(),
                wcag_criterion: "2.4.1",
            });
        }
    }
}

// ---------------------------------------------------------------------------
// Rule 14: UniqueIds (WCAG 4.1.1)
// ---------------------------------------------------------------------------

fn check_unique_ids(dom: &DomNode, all_ids: &HashSet<String>, issues: &mut Vec<A11yIssue>) {
    let mut seen: HashMap<String, u32> = HashMap::new();
    for node in dom.flatten() {
        if let Some(id) = node.get_attr("id") {
            if let Some(&_prev_line) = seen.get(id) {
                issues.push(A11yIssue {
                    rule: A11yRule::UniqueIds,
                    severity: A11ySeverity::Error,
                    message: format!("Duplicate id: {}", id),
                    element: format!("id=\"{}\"", id),
                    line: node.line,
                    suggestion: "IDs must be unique within the page".to_string(),
                    wcag_criterion: "4.1.1",
                });
            } else {
                seen.insert(id.to_string(), node.line);
            }
        }
    }

    for node in dom.flatten() {
        for attr in &["for", "aria-labelledby", "aria-describedby"] {
            let val = node.get_attr(attr);
            if let Some(refs) = val {
                for id in refs.split_whitespace() {
                    if !all_ids.contains(id) {
                        issues.push(A11yIssue {
                            rule: A11yRule::UniqueIds,
                            severity: A11ySeverity::Error,
                            message: format!("{} references non-existent id: {}", attr, id),
                            element: node.source_snippet.clone(),
                            line: node.line,
                            suggestion: "Ensure the referenced id exists in the document".to_string(),
                            wcag_criterion: "4.1.1",
                        });
                    }
                }
            }
        }
    }
}

// ---------------------------------------------------------------------------
// Rule 15: RoleAttributes (WCAG 1.3.1)
// ---------------------------------------------------------------------------

const VALID_ARIA_ROLES: &[&str] = &[
    "alert", "alertdialog", "application", "article", "banner", "button", "cell", "checkbox",
    "columnheader", "combobox", "complementary", "contentinfo", "definition", "dialog", "directory",
    "document", "feed", "figure", "form", "grid", "gridcell", "group", "heading", "img", "link",
    "list", "listbox", "listitem", "log", "main", "marquee", "math", "menu", "menubar", "menuitem",
    "menuitemcheckbox", "menuitemradio", "navigation", "none", "note", "option", "presentation",
    "progressbar", "radio", "radiogroup", "region", "row", "rowgroup", "rowheader", "scrollbar",
    "search", "searchbox", "separator", "slider", "spinbutton", "status", "switch", "tab", "table",
    "tablist", "tabpanel", "term", "textbox", "timer", "toolbar", "tooltip", "tree", "treegrid",
    "treeitem",
];

fn check_role_attributes(dom: &DomNode, _all_ids: &HashSet<String>, issues: &mut Vec<A11yIssue>) {
    let flat = dom.flatten();
    let has_main = flat
        .iter()
        .any(|n| n.tag == "main" || n.get_attr("role") == Some("main"));
    if !has_main && flat.iter().any(|n| n.tag == "body" || n.tag == "div") {
        issues.push(A11yIssue {
            rule: A11yRule::RoleAttributes,
            severity: A11ySeverity::Warning,
            message: "Page should have role=\"main\" or <main>".to_string(),
            element: "document".to_string(),
            line: 1,
            suggestion: "Add main landmark".to_string(),
            wcag_criterion: "1.3.1",
        });
    }

    for node in flat {
        if let Some(role) = node.get_attr("role") {
            let role_lower = role.to_lowercase();
            if !VALID_ARIA_ROLES.contains(&role_lower.as_str()) {
                issues.push(A11yIssue {
                    rule: A11yRule::RoleAttributes,
                    severity: A11ySeverity::Warning,
                    message: format!("Invalid ARIA role: {}", role),
                    element: node.source_snippet.clone(),
                    line: node.line,
                    suggestion: "Use a valid ARIA role".to_string(),
                    wcag_criterion: "1.3.1",
                });
            }
            if role_lower == "button" && node.tag != "button" {
                let tabindex = node.get_attr("tabindex").or_else(|| node.get_attr("tabIndex"));
                if tabindex != Some("0") {
                    issues.push(A11yIssue {
                        rule: A11yRule::RoleAttributes,
                        severity: A11ySeverity::Error,
                        message: "role=\"button\" requires tabindex=\"0\" for keyboard access".to_string(),
                        element: node.source_snippet.clone(),
                        line: node.line,
                        suggestion: "Add tabindex=\"0\"".to_string(),
                        wcag_criterion: "1.3.1",
                    });
                }
            }
        }
    }
}

// ---------------------------------------------------------------------------
// User Journey Simulation
// ---------------------------------------------------------------------------

/// Result of simulating a keyboard user journey.
#[derive(Debug, Clone)]
pub struct UserJourneyResult {
    pub tab_order: Vec<FocusableElement>,
    pub focus_traps: Vec<FocusTrapIssue>,
    pub unreachable_interactive: Vec<UnreachableElement>,
    pub issues: Vec<A11yIssue>,
}

/// A focusable element in the tab order.
#[derive(Debug, Clone)]
pub struct FocusableElement {
    pub tag: String,
    pub role: String,
    pub accessible_name: String,
    pub tab_index: i32,
    pub order_index: usize,
    pub is_visible: bool,
    pub bounding_box: Option<super::browser::BoundingBox>,
}

/// A focus trap: tabbing from this element loops back instead of continuing.
#[derive(Debug, Clone)]
pub struct FocusTrapIssue {
    pub element: String,
    pub accessible_name: String,
    pub message: String,
}

/// An interactive element that cannot be reached via keyboard.
#[derive(Debug, Clone)]
pub struct UnreachableElement {
    pub tag: String,
    pub role: String,
    pub text: String,
    pub reason: String,
}

/// Simulate a keyboard user navigating the page via Tab key.
/// Returns the tab order, any focus traps, and unreachable interactive elements.
pub fn simulate_keyboard_journey(snapshot: &PageSnapshot) -> UserJourneyResult {
    let mut focusable = collect_focusable_elements(&snapshot.dom);
    let mut unreachable = Vec::new();
    let mut issues = Vec::new();

    // Sort by tab index: tabindex > 0 first (in order), then tabindex = 0 / natural order
    focusable.sort_by(|a, b| {
        let a_idx = if a.tab_index > 0 { a.tab_index } else { i32::MAX };
        let b_idx = if b.tab_index > 0 { b.tab_index } else { i32::MAX };
        a_idx.cmp(&b_idx)
    });

    // Assign order indices
    for (i, elem) in focusable.iter_mut().enumerate() {
        elem.order_index = i;
    }

    // Check for interactive elements not in the tab order
    check_unreachable_interactive(&snapshot.dom, &focusable, &mut unreachable);

    // Check for focus traps (elements where tab loops back)
    let focus_traps = detect_focus_traps(&focusable);

    // Check for invisible focusable elements
    for elem in &focusable {
        if !elem.is_visible {
            issues.push(A11yIssue {
                rule: A11yRule::KeyboardAccessible,
                severity: A11ySeverity::Warning,
                message: format!(
                    "Focusable element <{}> '{}' is not visible",
                    elem.tag, elem.accessible_name
                ),
                element: format!("<{}>", elem.tag),
                line: 0,
                suggestion: "Hidden elements should not be focusable (add tabindex=\"-1\")".to_string(),
                wcag_criterion: "2.4.7",
            });
        }
    }

    // Check for positive tabindex (anti-pattern)
    let positive_tabindex: Vec<_> = focusable.iter()
        .filter(|e| e.tab_index > 0)
        .collect();
    if !positive_tabindex.is_empty() {
        issues.push(A11yIssue {
            rule: A11yRule::KeyboardAccessible,
            severity: A11ySeverity::Warning,
            message: format!(
                "{} element(s) use positive tabindex, which disrupts natural tab order",
                positive_tabindex.len()
            ),
            element: positive_tabindex.iter().map(|e| e.tag.clone()).collect::<Vec<_>>().join(", "),
            line: 0,
            suggestion: "Use tabindex=\"0\" instead and rely on DOM order".to_string(),
            wcag_criterion: "2.4.3",
        });
    }

    // Check for elements without accessible names
    for elem in &focusable {
        if elem.accessible_name.is_empty() && is_name_required(&elem.tag, &elem.role) {
            issues.push(A11yIssue {
                rule: A11yRule::AriaLabels,
                severity: A11ySeverity::Error,
                message: format!(
                    "Focusable <{}> has no accessible name",
                    elem.tag
                ),
                element: format!("<{}>", elem.tag),
                line: 0,
                suggestion: "Add aria-label, aria-labelledby, or visible text content".to_string(),
                wcag_criterion: "4.1.2",
            });
        }
    }

    for elem in &unreachable {
        issues.push(A11yIssue {
            rule: A11yRule::KeyboardAccessible,
            severity: A11ySeverity::Error,
            message: format!(
                "Interactive <{}> (role={}) cannot be reached via keyboard: {}",
                elem.tag, elem.role, elem.reason
            ),
            element: format!("<{}>", elem.tag),
            line: 0,
            suggestion: "Add tabindex=\"0\" or use a natively focusable element".to_string(),
            wcag_criterion: "2.1.1",
        });
    }

    UserJourneyResult {
        tab_order: focusable,
        focus_traps,
        unreachable_interactive: unreachable,
        issues,
    }
}

fn collect_focusable_elements(node: &RenderedNode) -> Vec<FocusableElement> {
    let mut out = Vec::new();
    collect_focusable_recursive(node, &mut out);
    out
}

fn collect_focusable_recursive(node: &RenderedNode, out: &mut Vec<FocusableElement>) {
    let tag = node.tag.to_lowercase();
    let tab_index = node.accessibility.tab_index.unwrap_or_else(|| {
        if is_natively_focusable(&tag) { 0 } else { -1 }
    });

    // tabindex >= 0 means it's in the tab order
    if tab_index >= 0 {
        out.push(FocusableElement {
            tag: tag.clone(),
            role: node.accessibility.role.clone(),
            accessible_name: node.accessibility.name.clone(),
            tab_index,
            order_index: 0,
            is_visible: node.is_visible,
            bounding_box: node.bounding_box.clone(),
        });
    }

    for child in &node.children {
        collect_focusable_recursive(child, out);
    }
}

fn is_natively_focusable(tag: &str) -> bool {
    matches!(tag,
        "a" | "button" | "input" | "select" | "textarea" | "details" | "summary"
    )
}

fn is_name_required(tag: &str, role: &str) -> bool {
    matches!(tag, "a" | "button" | "input" | "select" | "textarea")
        || matches!(role, "button" | "link" | "checkbox" | "radio" | "tab" | "menuitem")
}

fn check_unreachable_interactive(
    node: &RenderedNode,
    focusable: &[FocusableElement],
    unreachable: &mut Vec<UnreachableElement>,
) {
    let tag = node.tag.to_lowercase();
    let is_interactive = node.accessibility.is_interactive
        || matches!(tag.as_str(), "a" | "button" | "input" | "select" | "textarea")
        || node.attributes.get("onclick").is_some()
        || node.attributes.get("role").map_or(false, |r|
            matches!(r.as_str(), "button" | "link" | "checkbox" | "radio" | "tab" | "menuitem")
        );

    if is_interactive && node.is_visible {
        let in_tab_order = focusable.iter().any(|f|
            f.tag == tag && f.accessible_name == node.accessibility.name
        );
        if !in_tab_order {
            let reason = if node.accessibility.tab_index == Some(-1) {
                "tabindex=\"-1\" explicitly removes it from tab order".to_string()
            } else if !is_natively_focusable(&tag) && node.accessibility.tab_index.is_none() {
                "non-native interactive element without tabindex".to_string()
            } else {
                "not reachable via Tab".to_string()
            };
            unreachable.push(UnreachableElement {
                tag: tag.clone(),
                role: node.accessibility.role.clone(),
                text: node.text_content.chars().take(50).collect(),
                reason,
            });
        }
    }

    for child in &node.children {
        check_unreachable_interactive(child, focusable, unreachable);
    }
}

fn detect_focus_traps(focusable: &[FocusableElement]) -> Vec<FocusTrapIssue> {
    let mut traps = Vec::new();

    if focusable.len() < 2 {
        return traps;
    }

    // Check if all focusable elements are contained within the same small
    // bounding region (potential modal focus trap without escape mechanism)
    let with_bounds: Vec<_> = focusable.iter()
        .filter_map(|e| e.bounding_box.as_ref().map(|b| (e, b)))
        .collect();

    if with_bounds.len() >= 2 {
        let min_x = with_bounds.iter().map(|(_, b)| b.x as i32).min().unwrap_or(0);
        let max_x = with_bounds.iter().map(|(_, b)| (b.x + b.width) as i32).max().unwrap_or(0);
        let min_y = with_bounds.iter().map(|(_, b)| b.y as i32).min().unwrap_or(0);
        let max_y = with_bounds.iter().map(|(_, b)| (b.y + b.height) as i32).max().unwrap_or(0);

        let region_width = max_x - min_x;
        let region_height = max_y - min_y;

        // If all focusable content is in a small region (< 400x400), might be a modal
        if region_width < 400 && region_height < 400 && focusable.len() <= 10 {
            let has_close = focusable.iter().any(|e|
                e.accessible_name.to_lowercase().contains("close")
                || e.accessible_name.to_lowercase().contains("dismiss")
                || e.role == "button"
            );
            if !has_close {
                traps.push(FocusTrapIssue {
                    element: "modal-like region".to_string(),
                    accessible_name: "".to_string(),
                    message: "All focusable elements are in a small region without a close/dismiss control. \
                              This may trap keyboard users.".to_string(),
                });
            }
        }
    }

    traps
}

// ---------------------------------------------------------------------------
// WCAG 2.2 new criteria (Layer 1 enhancements)
// ---------------------------------------------------------------------------

/// WCAG 2.5.8 Target Size (Minimum) — flag interactive elements < 24x24px.
pub fn check_target_size(snapshot: &PageSnapshot) -> Vec<A11yIssue> {
    let mut issues = Vec::new();
    check_target_size_node(&snapshot.dom, &mut issues);
    issues
}

fn check_target_size_node(node: &RenderedNode, issues: &mut Vec<A11yIssue>) {
    if node.accessibility.is_interactive {
        if let Some(ref bbox) = node.bounding_box {
            if bbox.width > 0.0 && bbox.height > 0.0 && (bbox.width < 24.0 || bbox.height < 24.0) {
                issues.push(A11yIssue {
                    rule: A11yRule::KeyboardAccessible,
                    severity: if bbox.width < 24.0 && bbox.height < 24.0 { A11ySeverity::Error } else { A11ySeverity::Warning },
                    message: format!(
                        "Interactive element {}x{}px is smaller than 24x24px minimum (WCAG 2.5.8)",
                        bbox.width as u32, bbox.height as u32
                    ),
                    element: format!("<{}>", node.tag),
                    line: 0,
                    suggestion: "Ensure touch/click targets are at least 24x24 CSS pixels.".into(),
                    wcag_criterion: "2.5.8",
                });
            }
        }
    }
    for child in &node.children {
        check_target_size_node(child, issues);
    }
}

/// WCAG 2.5.7 Dragging Movements — flag drag handlers without click/keyboard alternatives.
pub fn check_dragging_movements(source: &str) -> Vec<A11yIssue> {
    let mut issues = Vec::new();
    let drag_patterns = ["ondrag", "ondragstart", "onmousedown.*onmousemove", "draggable=\"true\""];
    let alt_patterns = ["onclick", "onkeydown", "onkeypress", "onkeyup", "role=\"button\""];

    for (line_num, line) in source.lines().enumerate() {
        let lower = line.to_lowercase();
        let has_drag = drag_patterns.iter().any(|p| lower.contains(&p.to_lowercase()));
        if has_drag {
            let has_alt = alt_patterns.iter().any(|p| lower.contains(&p.to_lowercase()));
            if !has_alt {
                issues.push(A11yIssue {
                    rule: A11yRule::KeyboardAccessible,
                    severity: A11ySeverity::Warning,
                    message: "Drag interaction without click/keyboard alternative (WCAG 2.5.7)".into(),
                    element: line.trim().chars().take(80).collect(),
                    line: (line_num + 1) as u32,
                    suggestion: "Provide a click or keyboard-based alternative for drag-and-drop.".into(),
                    wcag_criterion: "2.5.7",
                });
            }
        }
    }
    issues
}

// ---------------------------------------------------------------------------
// Layer 3: Spatial Intelligence
// ---------------------------------------------------------------------------

/// Spatial analysis result for a page snapshot.
#[derive(Debug, Clone, Default, serde::Serialize, serde::Deserialize)]
pub struct SpatialAnalysis {
    pub viewport_clipped: Vec<SpatialIssue>,
    pub overlapping: Vec<SpatialIssue>,
    pub small_targets: Vec<SpatialIssue>,
    pub focus_obscured: Vec<SpatialIssue>,
    pub spacing_violations: Vec<SpatialIssue>,
    pub missing_scroll: Vec<SpatialIssue>,
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
pub struct SpatialIssue {
    pub kind: String,
    pub severity: A11ySeverity,
    pub message: String,
    pub element: String,
    pub bounding_box: Option<crate::browser::BoundingBox>,
}

/// Run spatial intelligence checks on a page snapshot.
pub fn check_spatial(snapshot: &PageSnapshot, viewport_w: f32, viewport_h: f32) -> SpatialAnalysis {
    let mut result = SpatialAnalysis::default();
    let interactive = collect_interactive_boxes(&snapshot.dom);
    let sticky_boxes = collect_sticky_boxes(&snapshot.dom);

    for (tag, name, bbox) in &interactive {
        // Viewport clipping
        if bbox.x + bbox.width > viewport_w || bbox.y + bbox.height > viewport_h
            || bbox.x < 0.0 || bbox.y < 0.0
        {
            result.viewport_clipped.push(SpatialIssue {
                kind: "viewport_clip".into(),
                severity: A11ySeverity::Error,
                message: format!("{} '{}' is clipped by viewport", tag, name),
                element: format!("<{}>", tag),
                bounding_box: Some(bbox.clone()),
            });
        }
        // Target size (24px minimum for AA)
        if bbox.width > 0.0 && bbox.height > 0.0 && (bbox.width < 24.0 || bbox.height < 24.0) {
            result.small_targets.push(SpatialIssue {
                kind: "target_size".into(),
                severity: A11ySeverity::Warning,
                message: format!("{} '{}' is {}x{}px (min 24x24)", tag, name, bbox.width as u32, bbox.height as u32),
                element: format!("<{}>", tag),
                bounding_box: Some(bbox.clone()),
            });
        }
        // Focus obscured by sticky/fixed
        for (sticky_tag, sticky_bbox) in &sticky_boxes {
            if boxes_overlap(bbox, sticky_bbox) {
                result.focus_obscured.push(SpatialIssue {
                    kind: "focus_obscured".into(),
                    severity: A11ySeverity::Warning,
                    message: format!("{} '{}' may be obscured by sticky <{}>", tag, name, sticky_tag),
                    element: format!("<{}>", tag),
                    bounding_box: Some(bbox.clone()),
                });
            }
        }
    }

    // Overlap detection (sweep-line for interactive pairs)
    let sorted: Vec<_> = interactive.iter().enumerate().collect();
    for i in 0..sorted.len() {
        for j in (i + 1)..sorted.len() {
            let (_, (tag_a, name_a, box_a)) = &sorted[i];
            let (_, (tag_b, name_b, box_b)) = &sorted[j];
            if boxes_overlap(box_a, box_b) {
                result.overlapping.push(SpatialIssue {
                    kind: "overlap".into(),
                    severity: A11ySeverity::Error,
                    message: format!("<{}> '{}' overlaps <{}> '{}'", tag_a, name_a, tag_b, name_b),
                    element: format!("<{}> and <{}>", tag_a, tag_b),
                    bounding_box: Some((*box_a).clone()),
                });
            }
        }
    }

    // Spacing between adjacent interactive elements
    for i in 0..interactive.len().saturating_sub(1) {
        let (_, _, box_a) = &interactive[i];
        let (tag_b, name_b, box_b) = &interactive[i + 1];
        let gap_x = (box_b.x - (box_a.x + box_a.width)).max(0.0);
        let gap_y = (box_b.y - (box_a.y + box_a.height)).max(0.0);
        let gap = gap_x.min(gap_y);
        if gap < 8.0 && gap >= 0.0 && !boxes_overlap(box_a, box_b) {
            result.spacing_violations.push(SpatialIssue {
                kind: "spacing".into(),
                severity: A11ySeverity::Info,
                message: format!("Gap between elements is {}px (min 8px recommended) near <{}>", gap as u32, tag_b),
                element: format!("<{}>", tag_b),
                bounding_box: Some(box_b.clone()),
            });
        }
    }

    // Missing scroll detection
    check_missing_scroll(&snapshot.dom, &mut result);

    result
}

fn collect_interactive_boxes(node: &RenderedNode) -> Vec<(String, String, crate::browser::BoundingBox)> {
    let mut result = Vec::new();
    collect_interactive_boxes_inner(node, &mut result);
    result
}

fn collect_interactive_boxes_inner(
    node: &RenderedNode,
    out: &mut Vec<(String, String, crate::browser::BoundingBox)>,
) {
    if node.accessibility.is_interactive || node.accessibility.is_focusable {
        if let Some(ref bbox) = node.bounding_box {
            out.push((
                node.tag.clone(),
                node.accessibility.name.clone(),
                bbox.clone(),
            ));
        }
    }
    for child in &node.children {
        collect_interactive_boxes_inner(child, out);
    }
}

fn collect_sticky_boxes(node: &RenderedNode) -> Vec<(String, crate::browser::BoundingBox)> {
    let mut result = Vec::new();
    collect_sticky_inner(node, &mut result);
    result
}

fn collect_sticky_inner(
    node: &RenderedNode,
    out: &mut Vec<(String, crate::browser::BoundingBox)>,
) {
    let pos = &node.computed_styles.position;
    if pos == "sticky" || pos == "fixed" {
        if let Some(ref bbox) = node.bounding_box {
            out.push((node.tag.clone(), bbox.clone()));
        }
    }
    for child in &node.children {
        collect_sticky_inner(child, out);
    }
}

fn boxes_overlap(a: &crate::browser::BoundingBox, b: &crate::browser::BoundingBox) -> bool {
    a.x < b.x + b.width && a.x + a.width > b.x
        && a.y < b.y + b.height && a.y + a.height > b.y
}

fn check_missing_scroll(node: &RenderedNode, result: &mut SpatialAnalysis) {
    if node.computed_styles.overflow == "hidden" {
        if let Some(ref bbox) = node.bounding_box {
            let child_max_y: f32 = node.children.iter()
                .filter_map(|c| c.bounding_box.as_ref().map(|b| b.y + b.height))
                .fold(0.0f32, f32::max);
            if child_max_y > bbox.y + bbox.height + 1.0 {
                result.missing_scroll.push(SpatialIssue {
                    kind: "missing_scroll".into(),
                    severity: A11ySeverity::Warning,
                    message: format!(
                        "<{}> has overflow:hidden but content exceeds container by {}px",
                        node.tag, (child_max_y - bbox.y - bbox.height) as u32
                    ),
                    element: format!("<{}>", node.tag),
                    bounding_box: Some(bbox.clone()),
                });
            }
        }
    }
    for child in &node.children {
        check_missing_scroll(child, result);
    }
}

// ---------------------------------------------------------------------------
// Layer 5: Cross-state graph analysis helpers
// ---------------------------------------------------------------------------

/// Types of code-graph-detectable accessibility issues.
#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
pub struct CrossStateIssue {
    pub component: String,
    pub issue_kind: CrossStateKind,
    pub message: String,
    pub source_file: Option<String>,
    pub source_line: Option<u32>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
pub enum CrossStateKind {
    ModalNoFocusTrap,
    FormNoAriaDescribedby,
    LoadingNoAriaBusy,
    EmptyStateNoSrText,
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

#[cfg(test)]
mod tests {
    use super::{
        check_accessibility, contrast_ratio, is_valid_bcp47_lang, parse_color, relative_luminance,
        A11yRule, Language,
    };

    #[test]
    fn detect_missing_alt_text() {
        let source = r#"
function Avatar() {
    return <img src="/user.png" />;
}
"#;
        let issues = check_accessibility(source, Language::Tsx, "Avatar.tsx");
        assert!(
            issues.iter().any(|i| matches!(i.rule, A11yRule::ImgAltText)),
            "should detect missing alt: {:?}",
            issues
        );
    }

    #[test]
    fn detect_form_label_issues() {
        let source = r#"
function Login() {
    return (
        <form>
            <input type="email" />
            <input type="password" />
            <button>Submit</button>
        </form>
    );
}
"#;
        let issues = check_accessibility(source, Language::Tsx, "Login.tsx");
        assert!(
            issues.iter().any(|i| matches!(i.rule, A11yRule::FormLabels)),
            "should detect form label issues: {:?}",
            issues
        );
    }

    #[test]
    fn form_label_wrapped_in_label_ok() {
        let source = r#"<label>Email <input type="email" /></label>"#;
        let issues = check_accessibility(source, Language::Html, "form.html");
        assert!(
            !issues.iter().any(|i| matches!(i.rule, A11yRule::FormLabels)),
            "wrapped input should not need separate label: {:?}",
            issues
        );
    }

    #[test]
    fn detect_heading_hierarchy() {
        let source = r#"
function Page() {
    return (
        <div>
            <h1>Title</h1>
            <h3>Skipped h2</h3>
        </div>
    );
}
"#;
        let issues = check_accessibility(source, Language::Tsx, "Page.tsx");
        assert!(
            issues.iter().any(|i| matches!(i.rule, A11yRule::HeadingHierarchy)),
            "should detect heading skip: {:?}",
            issues
        );
    }

    #[test]
    fn detect_duplicate_ids() {
        let source = r#"
function Form() {
    return (
        <div>
            <input id="email" />
            <input id="email" />
        </div>
    );
}
"#;
        let issues = check_accessibility(source, Language::Tsx, "Form.tsx");
        assert!(
            issues.iter().any(|i| matches!(i.rule, A11yRule::UniqueIds)),
            "should detect duplicate ids: {:?}",
            issues
        );
    }

    #[test]
    fn no_issue_for_valid_alt() {
        let source = r#"
function Image() {
    return <img src="/pic.png" alt="Description" />;
}
"#;
        let issues = check_accessibility(source, Language::Tsx, "Image.tsx");
        assert!(
            !issues.iter().any(|i| matches!(i.rule, A11yRule::ImgAltText)),
            "should not flag valid alt: {:?}",
            issues
        );
    }

    #[test]
    fn color_contrast_white_on_white() {
        let ratio = contrast_ratio(
            relative_luminance(1.0, 1.0, 1.0),
            relative_luminance(1.0, 1.0, 1.0),
        );
        assert!(
            (ratio - 1.0).abs() < 0.01,
            "white on white should be 1:1, got {}",
            ratio
        );
    }

    #[test]
    fn color_contrast_black_on_white() {
        let ratio = contrast_ratio(
            relative_luminance(0.0, 0.0, 0.0),
            relative_luminance(1.0, 1.0, 1.0),
        );
        assert!(
            ratio > 20.0,
            "black on white should be ~21:1, got {}",
            ratio
        );
    }

    #[test]
    fn parse_hex_color() {
        let white = parse_color("#fff").expect("#fff should parse");
        assert!((white.0 - 1.0).abs() < 0.01, "R should be ~1.0 for #fff: {}", white.0);
        assert!((white.1 - 1.0).abs() < 0.01, "G should be ~1.0 for #fff: {}", white.1);
        assert!((white.2 - 1.0).abs() < 0.01, "B should be ~1.0 for #fff: {}", white.2);

        let black = parse_color("#000000").expect("#000000 should parse");
        assert!(black.0.abs() < 0.01, "R should be ~0 for #000000: {}", black.0);

        let red = parse_color("#ff0000").expect("#ff0000 should parse");
        assert!((red.0 - 1.0).abs() < 0.01, "R should be ~1.0 for #ff0000");
        assert!(red.1.abs() < 0.01, "G should be ~0 for #ff0000");
    }

    #[test]
    fn parse_rgb_color() {
        let red = parse_color("rgb(255, 0, 0)").expect("rgb(255,0,0) should parse");
        assert!((red.0 - 1.0).abs() < 0.01, "R should be ~1.0");
        assert!(red.1.abs() < 0.01, "G should be ~0");
        assert!(red.2.abs() < 0.01, "B should be ~0");

        let green = parse_color("rgb(0, 128, 0)").expect("rgb(0,128,0) should parse");
        assert!(green.0.abs() < 0.01, "R should be ~0");
        assert!((green.1 - 128.0/255.0).abs() < 0.01, "G should be ~0.502");
    }

    #[test]
    fn parse_named_colors() {
        let white = parse_color("white").expect("'white' should parse");
        assert!((white.0 - 1.0).abs() < 0.01 && (white.1 - 1.0).abs() < 0.01,
            "white should be (1,1,1): {:?}", white);

        let black = parse_color("black").expect("'black' should parse");
        assert!(black.0.abs() < 0.01 && black.1.abs() < 0.01 && black.2.abs() < 0.01,
            "black should be (0,0,0): {:?}", black);

        let red = parse_color("red").expect("'red' should parse");
        assert!((red.0 - 1.0).abs() < 0.01 && red.1.abs() < 0.01,
            "red should be (1,0,0): {:?}", red);
    }

    #[test]
    fn html_lang_attribute() {
        let source = r#"<!DOCTYPE html><html><head></head><body></body></html>"#;
        let issues = check_accessibility(source, Language::Html, "index.html");
        assert!(
            issues.iter().any(|i| matches!(i.rule, A11yRule::LangAttribute)),
            "should detect missing lang: {:?}",
            issues
        );
    }

    #[test]
    fn html_valid_lang_no_issue() {
        let source = r#"<!DOCTYPE html><html lang="en"><head></head><body></body></html>"#;
        let issues = check_accessibility(source, Language::Html, "index.html");
        assert!(
            !issues.iter().any(|i| matches!(i.rule, A11yRule::LangAttribute)),
            "should not flag valid lang: {:?}",
            issues
        );
    }

    #[test]
    fn aria_labelledby_invalid_ref() {
        let source = r#"
function Form() {
    return (
        <div>
            <input aria-labelledby="nonexistent" />
        </div>
    );
}
"#;
        let issues = check_accessibility(source, Language::Tsx, "Form.tsx");
        assert!(
            issues.iter().any(|i| matches!(i.rule, A11yRule::UniqueIds)),
            "should detect invalid aria-labelledby ref: {:?}",
            issues
        );
    }

    #[test]
    fn button_without_text() {
        let source = r#"<button></button>"#;
        let issues = check_accessibility(source, Language::Html, "page.html");
        assert!(
            issues.iter().any(|i| matches!(i.rule, A11yRule::ButtonText)),
            "should detect empty button: {:?}",
            issues
        );
    }

    #[test]
    fn link_click_here() {
        let source = r#"<a href="/page">Click here</a>"#;
        let issues = check_accessibility(source, Language::Html, "page.html");
        assert!(
            issues.iter().any(|i| matches!(i.rule, A11yRule::LinkText)),
            "should detect click here: {:?}",
            issues
        );
    }

    #[test]
    fn table_without_th() {
        let source = r#"<table><tr><td>A</td><td>B</td></tr></table>"#;
        let issues = check_accessibility(source, Language::Html, "page.html");
        assert!(
            issues.iter().any(|i| matches!(i.rule, A11yRule::TableHeaders)),
            "should detect table without th: {:?}",
            issues
        );
    }

    #[test]
    fn color_contrast_inline_style() {
        let source = r#"<span style="color: #ccc; background-color: #ddd;">Low contrast</span>"#;
        let issues = check_accessibility(source, Language::Html, "page.html");
        assert!(
            issues.iter().any(|i| matches!(i.rule, A11yRule::ColorContrast)),
            "should detect low contrast: {:?}",
            issues
        );
    }

    #[test]
    fn keyboard_div_onclick() {
        let source = r#"<div onClick={() => {}}>Click me</div>"#;
        let issues = check_accessibility(source, Language::Tsx, "Comp.tsx");
        assert!(
            issues.iter().any(|i| matches!(i.rule, A11yRule::KeyboardAccessible)),
            "should detect div with onClick without tabindex: {:?}",
            issues
        );
    }

    #[test]
    fn valid_bcp47_lang() {
        assert!(is_valid_bcp47_lang("en"));
        assert!(is_valid_bcp47_lang("en-US"));
        assert!(!is_valid_bcp47_lang("x"));
        assert!(!is_valid_bcp47_lang(""));
    }

    #[test]
    fn user_journey_tab_order() {
        use super::simulate_keyboard_journey;
        use crate::browser::*;

        let snapshot = PageSnapshot {
            url: "http://test".into(),
            title: "Test".into(),
            dom: RenderedNode {
                node_id: 1,
                tag: "body".into(),
                text_content: "".into(),
                attributes: Default::default(),
                children: vec![
                    RenderedNode {
                        node_id: 2,
                        tag: "a".into(),
                        text_content: "Link".into(),
                        attributes: [("href".into(), "/".into())].into(),
                        children: vec![],
                        computed_styles: ComputedStyles::default(),
                        accessibility: A11yInfo {
                            role: "link".into(),
                            name: "Link".into(),
                            is_focusable: true,
                            is_interactive: true,
                            tab_index: Some(0),
                            ..Default::default()
                        },
                        is_visible: true,
                        bounding_box: Some(BoundingBox { x: 10.0, y: 10.0, width: 100.0, height: 20.0 }),
                    },
                    RenderedNode {
                        node_id: 3,
                        tag: "button".into(),
                        text_content: "Submit".into(),
                        attributes: Default::default(),
                        children: vec![],
                        computed_styles: ComputedStyles::default(),
                        accessibility: A11yInfo {
                            role: "button".into(),
                            name: "Submit".into(),
                            is_focusable: true,
                            is_interactive: true,
                            tab_index: Some(0),
                            ..Default::default()
                        },
                        is_visible: true,
                        bounding_box: Some(BoundingBox { x: 10.0, y: 50.0, width: 100.0, height: 30.0 }),
                    },
                    RenderedNode {
                        node_id: 4,
                        tag: "input".into(),
                        text_content: "".into(),
                        attributes: [("type".into(), "text".into())].into(),
                        children: vec![],
                        computed_styles: ComputedStyles::default(),
                        accessibility: A11yInfo {
                            role: "textbox".into(),
                            name: "".into(),
                            is_focusable: true,
                            is_interactive: true,
                            tab_index: Some(0),
                            ..Default::default()
                        },
                        is_visible: true,
                        bounding_box: Some(BoundingBox { x: 10.0, y: 90.0, width: 200.0, height: 30.0 }),
                    },
                ],
                computed_styles: ComputedStyles::default(),
                accessibility: A11yInfo::default(),
                is_visible: true,
                bounding_box: Some(BoundingBox { x: 0.0, y: 0.0, width: 800.0, height: 600.0 }),
            },
            total_nodes: 4,
            interactive_elements: vec![],
            forms: vec![],
            links: vec![],
            headings: vec![],
            images: vec![],
            tables: vec![],
            landmarks: vec![],
            html_lang: Some("en".into()),
            all_ids: vec![],
        };

        let result = simulate_keyboard_journey(&snapshot);
        assert_eq!(result.tab_order.len(), 3, "should find 3 focusable elements");
        // Tab order must follow DOM order for equal tabindex values (all tabindex=0)
        let tags: Vec<&str> = result.tab_order.iter().map(|e| e.tag.as_str()).collect();
        assert_eq!(tags, vec!["a", "button", "input"],
            "tab order should follow DOM source order: {:?}", tags);

        // Input without accessible name should be flagged
        let name_issues: Vec<_> = result.issues.iter()
            .filter(|i| matches!(i.rule, A11yRule::AriaLabels))
            .collect();
        assert!(!name_issues.is_empty(), "input without name should be flagged");
    }

    #[test]
    fn user_journey_detects_unreachable_interactive() {
        use super::simulate_keyboard_journey;
        use crate::browser::*;

        let snapshot = PageSnapshot {
            url: "http://test".into(),
            title: "Test".into(),
            dom: RenderedNode {
                node_id: 1,
                tag: "body".into(),
                text_content: "".into(),
                attributes: Default::default(),
                children: vec![
                    RenderedNode {
                        node_id: 2,
                        tag: "div".into(),
                        text_content: "Click me".into(),
                        attributes: [("onclick".into(), "doSomething()".into())].into(),
                        children: vec![],
                        computed_styles: ComputedStyles::default(),
                        accessibility: A11yInfo {
                            role: "".into(),
                            name: "".into(),
                            is_interactive: true,
                            is_focusable: false,
                            tab_index: None,
                            ..Default::default()
                        },
                        is_visible: true,
                        bounding_box: Some(BoundingBox { x: 10.0, y: 10.0, width: 100.0, height: 30.0 }),
                    },
                ],
                computed_styles: ComputedStyles::default(),
                accessibility: A11yInfo::default(),
                is_visible: true,
                bounding_box: Some(BoundingBox { x: 0.0, y: 0.0, width: 800.0, height: 600.0 }),
            },
            total_nodes: 2,
            interactive_elements: vec![],
            forms: vec![],
            links: vec![],
            headings: vec![],
            images: vec![],
            tables: vec![],
            landmarks: vec![],
            html_lang: Some("en".into()),
            all_ids: vec![],
        };

        let result = simulate_keyboard_journey(&snapshot);
        assert!(result.tab_order.is_empty(), "div without tabindex should not be in tab order");
        assert!(!result.unreachable_interactive.is_empty(),
            "div with onclick should be flagged as unreachable");
        assert!(result.issues.iter().any(|i| matches!(i.rule, A11yRule::KeyboardAccessible)),
            "should produce keyboard accessibility issue");
    }
}
