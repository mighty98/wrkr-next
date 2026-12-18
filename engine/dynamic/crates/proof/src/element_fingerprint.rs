//! Element Fingerprint — multi-tier identity capture and resolution for replay.
//!
//! During a shadow walk, every action target gets a 6-tier fingerprint that
//! captures everything about the element: stable IDs, semantic identity,
//! structural context, visual/text content, DOM path, and code graph link.
//!
//! At replay time, the resolution cascade tries tiers from most reliable
//! (test_id) to least reliable (css_selector), each with a confidence score.
//! The code graph link (tier 6) is wrkr's unique self-healing mechanism:
//! if the component source changed, wrkr reads the new source to find the
//! element in the updated DOM.

use crate::browser::{BoundingBox, RenderedNode};
use serde::{Deserialize, Serialize};
use std::collections::HashMap;

/// Multi-tier fingerprint captured for each action target during a shadow walk.
/// Ordered from most stable (tier 1) to most fragile (tier 5), plus
/// code-graph link (tier 6) which is wrkr's unique self-healing mechanism.
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct ElementFingerprint {
    // Tier 1: Stable identifiers — confidence 0.95–0.99
    pub test_id: Option<String>,
    pub id: Option<String>,
    pub name: Option<String>,

    // Tier 2: Semantic identity — confidence 0.85–0.90
    pub role: String,
    pub ax_name: String,
    pub ax_description: Option<String>,
    pub tag: String,
    pub input_type: Option<String>,

    // Tier 3: Structural context — confidence 0.75–0.85
    pub form_context: Option<String>,
    pub landmark: Option<String>,
    pub heading_context: Option<String>,
    pub list_position: Option<usize>,

    // Tier 4: Visual/text — confidence 0.60–0.75
    pub text_content: String,
    pub placeholder: Option<String>,
    pub label_text: Option<String>,

    // Tier 5: DOM path (fragile) — confidence 0.30
    pub css_selector: String,
    pub xpath: String,

    // Tier 6: Code graph link — confidence 0.80 if hash unchanged
    pub component_symbol: Option<String>,
    pub component_hash: Option<u64>,
    pub source_location: Option<String>,

    // Coordinates at capture time (for visual fallback)
    pub bbox_at_capture: Option<BoundingBox>,
}

/// Result of attempting to resolve a fingerprint against a live DOM.
#[derive(Debug, Clone)]
pub struct ResolvedElement {
    pub node_id: i64,
    pub selector: String,
    pub confidence: f64,
    pub resolution_tier: ResolutionTier,
    pub match_details: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
pub enum ResolutionTier {
    TestId,
    StableId,
    SemanticRoleName,
    SemanticLabelForm,
    TextHeading,
    CodeGraphUnchanged,
    CodeGraphChanged,
    CssSelector,
    Failed,
}

impl ResolutionTier {
    pub fn base_confidence(&self) -> f64 {
        match self {
            Self::TestId => 0.99,
            Self::StableId => 0.95,
            Self::SemanticRoleName => 0.90,
            Self::SemanticLabelForm => 0.85,
            Self::TextHeading => 0.75,
            Self::CodeGraphUnchanged => 0.80,
            Self::CodeGraphChanged => 0.40,
            Self::CssSelector => 0.30,
            Self::Failed => 0.0,
        }
    }
}

impl ElementFingerprint {
    /// Build a fingerprint from a RenderedNode and its context in the page.
    pub fn from_rendered_node(
        node: &RenderedNode,
        page_context: &PageContext,
    ) -> Self {
        let attrs = &node.attributes;

        let test_id = attrs.get("data-testid")
            .or_else(|| attrs.get("data-cy"))
            .or_else(|| attrs.get("data-test"))
            .or_else(|| attrs.get("data-test-id"))
            .cloned();

        let raw_id = attrs.get("id").cloned();
        let id = raw_id.filter(|id| !looks_auto_generated(id));

        let name = attrs.get("name").cloned();

        Self {
            test_id,
            id,
            name,
            role: node.accessibility.role.clone(),
            ax_name: node.accessibility.name.clone(),
            ax_description: if node.accessibility.description.is_empty() {
                None
            } else {
                Some(node.accessibility.description.clone())
            },
            tag: node.tag.clone(),
            input_type: attrs.get("type").cloned(),
            form_context: page_context.nearest_form.clone(),
            landmark: page_context.nearest_landmark.clone(),
            heading_context: page_context.nearest_heading.clone(),
            list_position: page_context.nth_of_type,
            text_content: node.text_content.clone(),
            placeholder: attrs.get("placeholder").cloned(),
            label_text: page_context.label_text.clone(),
            css_selector: page_context.css_selector.clone(),
            xpath: page_context.xpath.clone(),
            component_symbol: page_context.component_symbol.clone(),
            component_hash: page_context.component_hash,
            source_location: page_context.source_location.clone(),
            bbox_at_capture: node.bounding_box.clone(),
        }
    }

    /// Attempt to resolve this fingerprint against a list of candidate nodes.
    /// Returns the best match with its confidence score, or None if no match.
    pub fn resolve(&self, candidates: &[CandidateNode]) -> Option<ResolvedElement> {
        // Tier 1: test_id
        if let Some(ref test_id) = self.test_id {
            if let Some(c) = candidates.iter().find(|c| c.test_id.as_deref() == Some(test_id)) {
                return Some(ResolvedElement {
                    node_id: c.node_id,
                    selector: format!("[data-testid=\"{}\"]", test_id),
                    confidence: ResolutionTier::TestId.base_confidence(),
                    resolution_tier: ResolutionTier::TestId,
                    match_details: format!("data-testid={}", test_id),
                });
            }
        }

        // Tier 2: stable id
        if let Some(ref id) = self.id {
            if let Some(c) = candidates.iter().find(|c| c.id.as_deref() == Some(id)) {
                return Some(ResolvedElement {
                    node_id: c.node_id,
                    selector: format!("#{}", id),
                    confidence: ResolutionTier::StableId.base_confidence(),
                    resolution_tier: ResolutionTier::StableId,
                    match_details: format!("id={}", id),
                });
            }
        }

        // Tier 3: role + ax_name + landmark
        if !self.role.is_empty() && !self.ax_name.is_empty() {
            let matches: Vec<_> = candidates
                .iter()
                .filter(|c| c.role == self.role && c.ax_name == self.ax_name)
                .collect();
            if matches.len() == 1 {
                let c = matches[0];
                let mut confidence = ResolutionTier::SemanticRoleName.base_confidence();
                if self.landmark.is_some() && c.landmark == self.landmark {
                    confidence = (confidence + 0.05).min(0.99);
                }
                return Some(ResolvedElement {
                    node_id: c.node_id,
                    selector: c.selector.clone(),
                    confidence,
                    resolution_tier: ResolutionTier::SemanticRoleName,
                    match_details: format!("role={} name={}", self.role, self.ax_name),
                });
            }
        }

        // Tier 4: role + label_text + form_context
        if !self.role.is_empty() {
            if let Some(ref label) = self.label_text {
                let matches: Vec<_> = candidates
                    .iter()
                    .filter(|c| c.role == self.role && c.label_text.as_deref() == Some(label))
                    .collect();
                if matches.len() == 1 {
                    let c = matches[0];
                    let mut confidence = ResolutionTier::SemanticLabelForm.base_confidence();
                    if self.form_context.is_some() && c.form_context == self.form_context {
                        confidence = (confidence + 0.05).min(0.99);
                    }
                    return Some(ResolvedElement {
                        node_id: c.node_id,
                        selector: c.selector.clone(),
                        confidence,
                        resolution_tier: ResolutionTier::SemanticLabelForm,
                        match_details: format!("role={} label={}", self.role, label),
                    });
                }
            }
        }

        // Tier 5: role + text_content + heading_context
        if !self.text_content.is_empty() {
            let matches: Vec<_> = candidates
                .iter()
                .filter(|c| {
                    c.tag == self.tag
                        && normalize_text(&c.text_content) == normalize_text(&self.text_content)
                })
                .collect();
            if matches.len() == 1 {
                let c = matches[0];
                let mut confidence = ResolutionTier::TextHeading.base_confidence();
                if self.heading_context.is_some() && c.heading_context == self.heading_context {
                    confidence = (confidence + 0.05).min(0.99);
                }
                return Some(ResolvedElement {
                    node_id: c.node_id,
                    selector: c.selector.clone(),
                    confidence,
                    resolution_tier: ResolutionTier::TextHeading,
                    match_details: format!("tag={} text={}", self.tag, self.text_content),
                });
            }
        }

        // Tier 6: code graph — handled externally (requires graph access)
        // The caller should check component_symbol/component_hash before
        // falling through to this point.

        // Tier 7 (fallback): css_selector
        if !self.css_selector.is_empty() {
            if let Some(c) = candidates.iter().find(|c| c.selector == self.css_selector) {
                return Some(ResolvedElement {
                    node_id: c.node_id,
                    selector: self.css_selector.clone(),
                    confidence: ResolutionTier::CssSelector.base_confidence(),
                    resolution_tier: ResolutionTier::CssSelector,
                    match_details: format!("css={}", self.css_selector),
                });
            }
        }

        None
    }

    /// Minimum confidence threshold below which replay should pause.
    pub const PAUSE_THRESHOLD: f64 = 0.60;
}

/// Contextual information about an element's position in the page,
/// gathered during fingerprint capture.
#[derive(Debug, Clone, Default)]
pub struct PageContext {
    pub nearest_form: Option<String>,
    pub nearest_landmark: Option<String>,
    pub nearest_heading: Option<String>,
    pub nth_of_type: Option<usize>,
    pub label_text: Option<String>,
    pub css_selector: String,
    pub xpath: String,
    pub component_symbol: Option<String>,
    pub component_hash: Option<u64>,
    pub source_location: Option<String>,
}

/// A candidate node in the live DOM, used for resolution matching.
#[derive(Debug, Clone)]
pub struct CandidateNode {
    pub node_id: i64,
    pub tag: String,
    pub test_id: Option<String>,
    pub id: Option<String>,
    pub role: String,
    pub ax_name: String,
    pub text_content: String,
    pub label_text: Option<String>,
    pub form_context: Option<String>,
    pub landmark: Option<String>,
    pub heading_context: Option<String>,
    pub selector: String,
}

/// Build candidate nodes from a RenderedNode tree for resolution matching.
pub fn build_candidates(root: &RenderedNode) -> Vec<CandidateNode> {
    let mut candidates = Vec::new();
    collect_candidates(root, &mut candidates, &mut Vec::new());
    candidates
}

fn collect_candidates(
    node: &RenderedNode,
    out: &mut Vec<CandidateNode>,
    context_stack: &mut Vec<ContextFrame>,
) {
    let nearest_landmark = context_stack
        .iter()
        .rev()
        .find_map(|f| f.landmark.clone());
    let nearest_heading = context_stack
        .iter()
        .rev()
        .find_map(|f| f.heading.clone());
    let nearest_form = context_stack
        .iter()
        .rev()
        .find_map(|f| f.form.clone());

    if node.accessibility.is_interactive || node.accessibility.is_focusable {
        out.push(CandidateNode {
            node_id: node.node_id,
            tag: node.tag.clone(),
            test_id: node.attributes.get("data-testid")
                .or_else(|| node.attributes.get("data-cy"))
                .or_else(|| node.attributes.get("data-test"))
                .cloned(),
            id: node.attributes.get("id").cloned().filter(|id| !looks_auto_generated(id)),
            role: node.accessibility.role.clone(),
            ax_name: node.accessibility.name.clone(),
            text_content: node.text_content.clone(),
            label_text: None,
            form_context: nearest_form,
            landmark: nearest_landmark.clone(),
            heading_context: nearest_heading.clone(),
            selector: build_css_selector(node),
        });
    }

    let is_landmark = is_landmark_role(&node.accessibility.role)
        || matches!(node.tag.as_str(), "nav" | "main" | "header" | "footer" | "aside");
    let is_heading = node.tag.starts_with('h') && node.tag.len() == 2;
    let is_form = node.tag == "form";

    let frame = ContextFrame {
        landmark: if is_landmark { Some(node.accessibility.role.clone()) } else { None },
        heading: if is_heading { Some(node.text_content.clone()) } else { None },
        form: if is_form {
            Some(node.attributes.get("name").or(node.attributes.get("action"))
                .cloned().unwrap_or_else(|| "anonymous-form".to_string()))
        } else { None },
    };
    context_stack.push(frame);

    for child in &node.children {
        collect_candidates(child, out, context_stack);
    }

    context_stack.pop();
}

#[derive(Debug, Clone)]
struct ContextFrame {
    landmark: Option<String>,
    heading: Option<String>,
    form: Option<String>,
}

fn is_landmark_role(role: &str) -> bool {
    matches!(role, "banner" | "complementary" | "contentinfo" | "main" | "navigation" | "region" | "search" | "form")
}

fn build_css_selector(node: &RenderedNode) -> String {
    if let Some(id) = node.attributes.get("id") {
        if !looks_auto_generated(id) {
            return format!("#{}", id);
        }
    }
    if let Some(tid) = node.attributes.get("data-testid") {
        return format!("[data-testid=\"{}\"]", tid);
    }
    let classes: Vec<_> = node.attributes.get("class")
        .map(|c| c.split_whitespace().filter(|c| !looks_auto_generated(c)).collect())
        .unwrap_or_default();
    if !classes.is_empty() {
        return format!("{}.{}", node.tag, classes.join("."));
    }
    node.tag.clone()
}

fn looks_auto_generated(s: &str) -> bool {
    if s.len() > 20 { return true; }
    let hex_chars = s.chars().filter(|c| c.is_ascii_hexdigit()).count();
    if s.len() > 6 && hex_chars as f64 / s.len() as f64 > 0.7 {
        return true;
    }
    s.starts_with("__") || s.starts_with("css-") || s.starts_with("sc-")
        || s.contains("___") || s.starts_with("jsx-")
}

fn normalize_text(s: &str) -> String {
    s.split_whitespace().collect::<Vec<_>>().join(" ").to_lowercase()
}
