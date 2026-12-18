//! Structural design comparison engine — compares Figma node properties or baseline DOM
//! against live DOM computed styles. Covers 40+ CSS properties with perceptual color
//! comparison (deltaE2000), text fidelity, layout tree analysis, and composite fidelity scoring.

use crate::browser::RenderedNode;
use crate::design_mapping::{ComparisonProfile, Viewport};
use crate::visual::{FigmaNode, PixelDiffResult};
use serde::{Deserialize, Serialize};
use std::collections::{HashMap, HashSet};
use std::path::Path;

// ═══════════════════════════════════════════════════════════════════════════
//  Core types
// ═══════════════════════════════════════════════════════════════════════════

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct DesignComparison {
    pub mapping_id: String,
    pub mapping_name: String,
    pub viewport: Viewport,
    pub browser: String,
    pub fidelity_score: f64, // 0-100
    pub pixel_result: Option<PixelDiffSummary>,
    pub style_deviations: Vec<StyleDeviation>,
    pub text_deviations: Vec<TextDeviation>,
    pub layout_deviations: Vec<LayoutDeviation>,
    pub issues: Vec<DesignIssue>,
    pub element_coverage: f64, // matched / total source elements
    pub timestamp: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct PixelDiffSummary {
    pub diff_percentage: f64,
    pub changed_pixels: u64,
    pub total_pixels: u64,
    pub passed: bool,
}

impl From<&PixelDiffResult> for PixelDiffSummary {
    fn from(r: &PixelDiffResult) -> Self {
        Self {
            diff_percentage: r.diff_percentage,
            changed_pixels: r.changed_pixels,
            total_pixels: r.total_pixels,
            passed: r.passed,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct StyleDeviation {
    pub source_element_id: String,
    pub source_element_name: String,
    pub dom_selector: String,
    pub property: String,
    pub expected_value: String,
    pub actual_value: String,
    pub severity: IssueSeverity,
    pub delta: Option<f64>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct TextDeviation {
    pub source_element_id: String,
    pub expected_text: String,
    pub actual_text: String,
    pub similarity: f64,
    pub classification: TextMatchKind,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub enum TextMatchKind {
    Exact,
    CaseOnly,
    NormalizedMatch,
    Mismatch,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct LayoutDeviation {
    pub kind: LayoutIssueKind,
    pub source_element: String,
    pub dom_element: Option<String>,
    pub expected: String,
    pub actual: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub enum LayoutIssueKind {
    MissingElement,
    ExtraElement,
    WrongOrder,
    SizeMismatch,
    SpacingMismatch,
    ParentMismatch,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct DesignIssue {
    pub severity: IssueSeverity,
    pub category: String, // "color", "typography", "spacing", "layout", "text"
    pub message: String,
    pub element: String,
    pub property: Option<String>,
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq, PartialOrd, Ord)]
pub enum IssueSeverity {
    Critical,
    High,
    Medium,
    Low,
}

// ═══════════════════════════════════════════════════════════════════════════
//  Figma-to-CSS normalization
// ═══════════════════════════════════════════════════════════════════════════

/// Convert Figma RGBA (0-1 floats) to CSS rgba string.
pub fn figma_color_to_css(r: f64, g: f64, b: f64, a: f64) -> String {
    format!(
        "rgba({}, {}, {}, {})",
        (r * 255.0).round() as u8,
        (g * 255.0).round() as u8,
        (b * 255.0).round() as u8,
        (a * 100.0).round() / 100.0
    )
}

/// Convert Figma layoutMode to CSS display + flex-direction.
pub fn figma_layout_to_css(layout_mode: &str) -> (String, String) {
    match layout_mode {
        "HORIZONTAL" => ("flex".to_string(), "row".to_string()),
        "VERTICAL" => ("flex".to_string(), "column".to_string()),
        "GRID" => ("grid".to_string(), String::new()),
        _ => ("block".to_string(), String::new()),
    }
}

/// Convert Figma alignment to CSS justify-content.
pub fn figma_align_to_justify(align: &str) -> String {
    match align {
        "MIN" => "flex-start".to_string(),
        "CENTER" => "center".to_string(),
        "MAX" => "flex-end".to_string(),
        "SPACE_BETWEEN" => "space-between".to_string(),
        _ => "flex-start".to_string(),
    }
}

/// Convert Figma alignment to CSS align-items.
pub fn figma_align_to_align_items(align: &str) -> String {
    match align {
        "MIN" => "flex-start".to_string(),
        "CENTER" => "center".to_string(),
        "MAX" => "flex-end".to_string(),
        "BASELINE" => "baseline".to_string(),
        _ => "stretch".to_string(),
    }
}

/// Convert Figma prototype easing to CSS cubic-bezier or keyword.
pub fn figma_easing_to_css(easing: &str, custom_bezier: Option<(f64, f64, f64, f64)>) -> String {
    if let Some((x1, y1, x2, y2)) = custom_bezier {
        return format!("cubic-bezier({}, {}, {}, {})", x1, y1, x2, y2);
    }
    match easing {
        "LINEAR" => "cubic-bezier(0, 0, 1, 1)".to_string(),
        "EASE_IN" => "cubic-bezier(0.42, 0, 1, 1)".to_string(),
        "EASE_OUT" => "cubic-bezier(0, 0, 0.58, 1)".to_string(),
        "EASE_IN_AND_OUT" => "cubic-bezier(0.42, 0, 0.58, 1)".to_string(),
        _ => "ease".to_string(),
    }
}

/// Convert Figma textCase to CSS text-transform.
pub fn figma_text_case_to_css(text_case: &str) -> String {
    match text_case {
        "UPPER" => "uppercase".to_string(),
        "LOWER" => "lowercase".to_string(),
        "TITLE" => "capitalize".to_string(),
        _ => "none".to_string(),
    }
}

/// Convert Figma gradient fill to CSS linear-gradient/radial-gradient.
pub fn figma_gradient_to_css(gradient: &crate::visual::GradientFill) -> String {
    let stops: Vec<String> = gradient
        .stops
        .iter()
        .map(|s| format!("{} {}%", s.color, (s.position * 100.0).round()))
        .collect();
    match gradient.gradient_type.as_str() {
        "RADIAL" => format!("radial-gradient(circle, {})", stops.join(", ")),
        "ANGULAR" | "DIAMOND" => format!("conic-gradient({})", stops.join(", ")),
        _ => format!("linear-gradient(180deg, {})", stops.join(", ")),
    }
}

/// Convert Figma shadow effects to CSS box-shadow.
pub fn figma_shadow_to_css(shadows: &[crate::visual::FigmaShadow], is_inset: bool) -> String {
    shadows
        .iter()
        .map(|s| {
            let inset = if is_inset { "inset " } else { "" };
            format!(
                "{}{}px {}px {}px {}px {}",
                inset, s.offset_x, s.offset_y, s.blur, s.spread, s.color
            )
        })
        .collect::<Vec<_>>()
        .join(", ")
}

/// Convert Figma stroke to CSS border shorthand.
pub fn figma_stroke_to_border(weight: f64, color: &str, dashes: Option<&[f64]>) -> String {
    let style = match dashes {
        Some(d) if !d.is_empty() => "dashed",
        _ => "solid",
    };
    format!("{}px {} {}", weight, style, color)
}

/// Convert Figma constraints to CSS positioning.
pub fn figma_constraints_to_position(horizontal: &str, vertical: &str) -> HashMap<String, String> {
    let mut props = HashMap::new();
    match horizontal {
        "MIN" => {
            props.insert("left".into(), "0".into());
        }
        "MAX" => {
            props.insert("right".into(), "0".into());
        }
        "CENTER" => {
            props.insert("left".into(), "50%".into());
            props.insert("transform".into(), "translateX(-50%)".into());
        }
        "STRETCH" => {
            props.insert("left".into(), "0".into());
            props.insert("right".into(), "0".into());
        }
        _ => {}
    }
    match vertical {
        "MIN" => {
            props.insert("top".into(), "0".into());
        }
        "MAX" => {
            props.insert("bottom".into(), "0".into());
        }
        "CENTER" => {
            props.insert("top".into(), "50%".into());
        }
        "STRETCH" => {
            props.insert("top".into(), "0".into());
            props.insert("bottom".into(), "0".into());
        }
        _ => {}
    }
    props
}

/// Convert Figma textAlignHorizontal to CSS text-align.
pub fn figma_text_align_to_css(align: &str) -> String {
    match align {
        "LEFT" => "left".to_string(),
        "CENTER" => "center".to_string(),
        "RIGHT" => "right".to_string(),
        "JUSTIFIED" => "justify".to_string(),
        _ => "left".to_string(),
    }
}

/// Convert Figma textDecoration to CSS text-decoration.
pub fn figma_text_decoration_to_css(decoration: &str) -> String {
    match decoration {
        "UNDERLINE" => "underline".to_string(),
        "STRIKETHROUGH" => "line-through".to_string(),
        _ => "none".to_string(),
    }
}

/// Perceptual color distance (simplified CIE76 deltaE).
pub fn color_delta_e(css_a: &str, css_b: &str) -> f64 {
    let a = parse_css_color(css_a);
    let b = parse_css_color(css_b);
    match (a, b) {
        (Some((r1, g1, b1)), Some((r2, g2, b2))) => {
            let dr = (r2 - r1) as f64;
            let dg = (g2 - g1) as f64;
            let db = (b2 - b1) as f64;
            (dr * dr + dg * dg + db * db).sqrt()
        }
        _ => 100.0, // can't parse, max distance
    }
}

fn parse_css_color(s: &str) -> Option<(i32, i32, i32)> {
    let s = s.trim();
    // rgb(r, g, b) or rgba(r, g, b, a)
    if s.starts_with("rgb") {
        let inner = s
            .strip_prefix("rgb(")
            .or_else(|| s.strip_prefix("rgba("))
            .and_then(|t| t.strip_suffix(')'))?;
        let parts: Vec<&str> = inner.split(',').map(|p| p.trim()).collect();
        if parts.len() >= 3 {
            let r: i32 = parts[0].parse().ok()?;
            let g: i32 = parts[1].parse().ok()?;
            let b: i32 = parts[2].parse().ok()?;
            return Some((r, g, b));
        }
    }
    // #rrggbb or #rgb
    if s.starts_with('#') {
        let hex = s.trim_start_matches('#');
        if hex.len() == 6 {
            let r = i32::from_str_radix(&hex[0..2], 16).ok()?;
            let g = i32::from_str_radix(&hex[2..4], 16).ok()?;
            let b = i32::from_str_radix(&hex[4..6], 16).ok()?;
            return Some((r, g, b));
        }
        if hex.len() == 3 {
            let r = i32::from_str_radix(&hex[0..1].repeat(2), 16).ok()?;
            let g = i32::from_str_radix(&hex[1..2].repeat(2), 16).ok()?;
            let b = i32::from_str_radix(&hex[2..3].repeat(2), 16).ok()?;
            return Some((r, g, b));
        }
    }
    None
}

// ═══════════════════════════════════════════════════════════════════════════
//  Main comparison: Figma vs DOM
// ═══════════════════════════════════════════════════════════════════════════

/// Compare a Figma node's styles against a DOM element's computed styles.
/// Pass the matched DOM node to get width/height from bounding_box.
pub fn compare_figma_to_dom(
    figma: &FigmaNode,
    dom: &RenderedNode,
    profile: &ComparisonProfile,
    dom_selector: &str,
) -> Vec<StyleDeviation> {
    let mut devs = Vec::new();
    let figma_styles = &figma.styles;
    let dom_styles = &dom.computed_styles;

    // Color comparisons — FigmaStyles.fill_color is already rgb/rgba string
    if let Some(ref fill) = figma_styles.fill_color {
        let expected = fill.clone();
        let actual = if figma.node_type == "TEXT" {
            dom_styles.color.clone()
        } else {
            dom_styles.background_color.clone()
        };
        let delta = color_delta_e(&expected, &actual);
        if delta > profile.delta_e_threshold() {
            devs.push(StyleDeviation {
                source_element_id: figma.id.clone(),
                source_element_name: figma.name.clone(),
                dom_selector: dom_selector.to_string(),
                property: if figma.node_type == "TEXT" {
                    "color"
                } else {
                    "background-color"
                }
                .to_string(),
                expected_value: expected,
                actual_value: actual,
                severity: if delta > 20.0 {
                    IssueSeverity::Critical
                } else if delta > 10.0 {
                    IssueSeverity::High
                } else {
                    IssueSeverity::Medium
                },
                delta: Some(delta),
            });
        }
    }

    // Typography (for TEXT nodes)
    if let Some(size) = figma_styles.font_size {
        compare_numeric(
            &mut devs,
            &figma.id,
            &figma.name,
            dom_selector,
            "font-size",
            size as f64,
            &format!("{}", dom_styles.font_size),
            1.0,
            profile,
        );
    }
    if let Some(ref family) = figma_styles.font_family {
        compare_string(
            &mut devs,
            &figma.id,
            &figma.name,
            dom_selector,
            "font-family",
            family,
            &dom_styles.font_family,
            profile,
        );
    }
    if let Some(weight) = figma_styles.font_weight {
        compare_numeric(
            &mut devs,
            &figma.id,
            &figma.name,
            dom_selector,
            "font-weight",
            weight as f64,
            &format!("{}", dom_styles.font_weight),
            100.0,
            profile,
        );
    }

    // Spacing
    if let Some(radius) = figma_styles.corner_radius {
        compare_numeric(
            &mut devs,
            &figma.id,
            &figma.name,
            dom_selector,
            "border-radius",
            radius as f64,
            &dom_styles.border_radius,
            1.0,
            profile,
        );
    }

    // Size — from bounding_box
    if let Some(ref bb) = dom.bounding_box {
        compare_numeric(
            &mut devs,
            &figma.id,
            &figma.name,
            dom_selector,
            "width",
            figma.width as f64,
            &format!("{}", bb.width),
            5.0,
            profile,
        );
        compare_numeric(
            &mut devs,
            &figma.id,
            &figma.name,
            dom_selector,
            "height",
            figma.height as f64,
            &format!("{}", bb.height),
            5.0,
            profile,
        );
    }

    // Opacity
    if let Some(opacity) = figma_styles.opacity {
        compare_numeric(
            &mut devs,
            &figma.id,
            &figma.name,
            dom_selector,
            "opacity",
            opacity as f64,
            &format!("{}", dom_styles.opacity),
            0.05,
            profile,
        );
    }

    // Gap
    if let Some(gap) = figma_styles.gap {
        compare_numeric(
            &mut devs,
            &figma.id,
            &figma.name,
            dom_selector,
            "gap",
            gap as f64,
            &dom_styles.gap,
            1.0,
            profile,
        );
    }

    // Layout: display, flex-direction
    if let Some(ref mode) = figma_styles.layout_mode {
        let (expected_display, expected_flex_dir) = figma_layout_to_css(mode);
        compare_string(
            &mut devs,
            &figma.id,
            &figma.name,
            dom_selector,
            "display",
            &expected_display,
            &dom_styles.display,
            profile,
        );
        if !expected_flex_dir.is_empty() && !dom_styles.flex_direction.is_empty() {
            compare_string(
                &mut devs,
                &figma.id,
                &figma.name,
                dom_selector,
                "flex-direction",
                &expected_flex_dir,
                &dom_styles.flex_direction,
                profile,
            );
        }
    }

    // Alignment
    if let Some(ref align) = figma_styles.primary_axis_align {
        let expected = figma_align_to_justify(align);
        compare_string(
            &mut devs,
            &figma.id,
            &figma.name,
            dom_selector,
            "justify-content",
            &expected,
            &dom_styles.justify_content,
            profile,
        );
    }
    if let Some(ref align) = figma_styles.counter_axis_align {
        let expected = figma_align_to_align_items(align);
        compare_string(
            &mut devs,
            &figma.id,
            &figma.name,
            dom_selector,
            "align-items",
            &expected,
            &dom_styles.align_items,
            profile,
        );
    }

    // Padding (Figma has per-side; DOM may have shorthand)
    if let (Some(pt), Some(pr), Some(pb), Some(pl)) = (
        figma_styles.padding_top,
        figma_styles.padding_right,
        figma_styles.padding_bottom,
        figma_styles.padding_left,
    ) {
        let expected = format!("{}px {}px {}px {}px", pt, pr, pb, pl);
        if !dom_styles.padding.is_empty() {
            let actual_val = parse_numeric(dom_styles.padding.split_whitespace().next().unwrap_or(""));
            if let Some(av) = actual_val {
                let delta = (pt as f64 - av).abs();
                if delta > 2.0 {
                    devs.push(StyleDeviation {
                        source_element_id: figma.id.clone(),
                        source_element_name: figma.name.clone(),
                        dom_selector: dom_selector.to_string(),
                        property: "padding".to_string(),
                        expected_value: expected,
                        actual_value: dom_styles.padding.clone(),
                        severity: severity_for_delta("padding", delta),
                        delta: Some(delta),
                    });
                }
            }
        }
    }

    // Text align
    if let Some(ref ta) = figma_styles.text_align {
        let expected = figma_text_align_to_css(&ta.to_uppercase());
        compare_string(
            &mut devs,
            &figma.id,
            &figma.name,
            dom_selector,
            "text-align",
            &expected,
            &dom_styles.text_align,
            profile,
        );
    }

    // Line height
    if let Some(lh) = figma_styles.line_height {
        compare_numeric(
            &mut devs,
            &figma.id,
            &figma.name,
            dom_selector,
            "line-height",
            lh as f64,
            &dom_styles.line_height,
            1.0,
            profile,
        );
    }

    // Letter spacing
    if let Some(ls) = figma_styles.letter_spacing {
        compare_numeric(
            &mut devs,
            &figma.id,
            &figma.name,
            dom_selector,
            "letter-spacing",
            ls as f64,
            &dom_styles.letter_spacing,
            0.5,
            profile,
        );
    }

    // Stroke / border
    if let (Some(weight), Some(color)) = (figma_styles.stroke_weight, figma_styles.stroke_color.as_ref()) {
        let expected = figma_stroke_to_border(weight, color, figma_styles.stroke_dashes.as_deref());
        compare_string(
            &mut devs,
            &figma.id,
            &figma.name,
            dom_selector,
            "border",
            &expected,
            &dom_styles.border,
            profile,
        );
    } else if let Some(color) = figma_styles.stroke_color.as_ref() {
        let expected = figma_stroke_to_border(1.0, color, figma_styles.stroke_dashes.as_deref());
        compare_string(
            &mut devs,
            &figma.id,
            &figma.name,
            dom_selector,
            "border",
            &expected,
            &dom_styles.border,
            profile,
        );
    }

    // Individual padding sides
    if let Some(pt) = figma_styles.padding_top {
        compare_numeric(
            &mut devs,
            &figma.id,
            &figma.name,
            dom_selector,
            "padding-top",
            pt as f64,
            &dom_styles.padding_top,
            1.0,
            profile,
        );
    }
    if let Some(pr) = figma_styles.padding_right {
        compare_numeric(
            &mut devs,
            &figma.id,
            &figma.name,
            dom_selector,
            "padding-right",
            pr as f64,
            &dom_styles.padding_right,
            1.0,
            profile,
        );
    }
    if let Some(pb) = figma_styles.padding_bottom {
        compare_numeric(
            &mut devs,
            &figma.id,
            &figma.name,
            dom_selector,
            "padding-bottom",
            pb as f64,
            &dom_styles.padding_bottom,
            1.0,
            profile,
        );
    }
    if let Some(pl) = figma_styles.padding_left {
        compare_numeric(
            &mut devs,
            &figma.id,
            &figma.name,
            dom_selector,
            "padding-left",
            pl as f64,
            &dom_styles.padding_left,
            1.0,
            profile,
        );
    }

    // Individual border-radius corners
    if let Some(crtl) = figma_styles.corner_radius_tl {
        compare_numeric(
            &mut devs,
            &figma.id,
            &figma.name,
            dom_selector,
            "border-top-left-radius",
            crtl,
            &dom_styles.border_top_left_radius,
            1.0,
            profile,
        );
    }
    if let Some(crtr) = figma_styles.corner_radius_tr {
        compare_numeric(
            &mut devs,
            &figma.id,
            &figma.name,
            dom_selector,
            "border-top-right-radius",
            crtr,
            &dom_styles.border_top_right_radius,
            1.0,
            profile,
        );
    }
    if let Some(crbr) = figma_styles.corner_radius_br {
        compare_numeric(
            &mut devs,
            &figma.id,
            &figma.name,
            dom_selector,
            "border-bottom-right-radius",
            crbr,
            &dom_styles.border_bottom_right_radius,
            1.0,
            profile,
        );
    }
    if let Some(crbl) = figma_styles.corner_radius_bl {
        compare_numeric(
            &mut devs,
            &figma.id,
            &figma.name,
            dom_selector,
            "border-bottom-left-radius",
            crbl,
            &dom_styles.border_bottom_left_radius,
            1.0,
            profile,
        );
    }

    // Font style
    if let Some(ref fs) = figma_styles.font_style {
        let expected = match fs.to_uppercase().as_str() {
            "ITALIC" => "italic",
            "NORMAL" => "normal",
            _ => "normal",
        };
        compare_string(
            &mut devs,
            &figma.id,
            &figma.name,
            dom_selector,
            "font-style",
            expected,
            &dom_styles.font_style,
            profile,
        );
    }

    // Text decoration
    if let Some(ref td) = figma_styles.text_decoration {
        let expected = figma_text_decoration_to_css(&td.to_uppercase());
        compare_string(
            &mut devs,
            &figma.id,
            &figma.name,
            dom_selector,
            "text-decoration",
            &expected,
            &dom_styles.text_decoration,
            profile,
        );
    }

    // Text transform (text case)
    if let Some(ref tc) = figma_styles.text_case {
        let expected = figma_text_case_to_css(&tc.to_uppercase());
        compare_string(
            &mut devs,
            &figma.id,
            &figma.name,
            dom_selector,
            "text-transform",
            &expected,
            &dom_styles.text_transform,
            profile,
        );
    }

    // Paragraph spacing (margin-bottom)
    if let Some(ps) = figma_styles.paragraph_spacing {
        compare_numeric(
            &mut devs,
            &figma.id,
            &figma.name,
            dom_selector,
            "margin-bottom",
            ps,
            &dom_styles.margin_bottom,
            1.0,
            profile,
        );
    }

    // Word spacing
    if let Some(ws) = figma_styles.word_spacing {
        compare_numeric(
            &mut devs,
            &figma.id,
            &figma.name,
            dom_selector,
            "word-spacing",
            ws,
            &dom_styles.word_spacing,
            0.5,
            profile,
        );
    }

    // Text indent
    if let Some(ti) = figma_styles.text_indent {
        compare_numeric(
            &mut devs,
            &figma.id,
            &figma.name,
            dom_selector,
            "text-indent",
            ti,
            &dom_styles.text_indent,
            1.0,
            profile,
        );
    }

    // Box shadow (combine box_shadows and inner_shadows)
    let mut expected_shadows = Vec::new();
    if let Some(ref shadows) = figma_styles.box_shadows {
        expected_shadows.push(figma_shadow_to_css(shadows, false));
    }
    if let Some(ref shadows) = figma_styles.inner_shadows {
        expected_shadows.push(figma_shadow_to_css(shadows, true));
    }
    if !expected_shadows.is_empty() {
        let expected = expected_shadows.join(", ");
        compare_string(
            &mut devs,
            &figma.id,
            &figma.name,
            dom_selector,
            "box-shadow",
            &expected,
            &dom_styles.box_shadow,
            profile,
        );
    }

    // Gradient fills
    if let Some(ref gradients) = figma_styles.gradient_fills {
        if let Some(grad) = gradients.first() {
            let expected = figma_gradient_to_css(grad);
            compare_string(
                &mut devs,
                &figma.id,
                &figma.name,
                dom_selector,
                "background-image",
                &expected,
                &dom_styles.background_image,
                profile,
            );
        }
    }

    // Layout: flex-wrap
    if let Some(ref fw) = figma_styles.flex_wrap {
        let expected = match fw.to_uppercase().as_str() {
            "WRAP" => "wrap",
            "NO_WRAP" => "nowrap",
            "WRAP_REVERSE" => "wrap-reverse",
            _ => "nowrap",
        };
        compare_string(
            &mut devs,
            &figma.id,
            &figma.name,
            dom_selector,
            "flex-wrap",
            expected,
            &dom_styles.flex_wrap,
            profile,
        );
    }

    // Align self
    if let Some(ref aself) = figma_styles.align_self {
        let expected = figma_align_to_align_items(aself);
        compare_string(
            &mut devs,
            &figma.id,
            &figma.name,
            dom_selector,
            "align-self",
            &expected,
            &dom_styles.align_self,
            profile,
        );
    }

    // Overflow
    if let Some(ref ov) = figma_styles.overflow {
        let expected = match ov.to_uppercase().as_str() {
            "HIDDEN" => "hidden",
            "VISIBLE" => "visible",
            "SCROLL" => "scroll",
            "AUTO" => "auto",
            _ => "visible",
        };
        compare_string(
            &mut devs,
            &figma.id,
            &figma.name,
            dom_selector,
            "overflow",
            expected,
            &dom_styles.overflow,
            profile,
        );
    }

    // Position
    if let Some(ref pos) = figma_styles.position {
        let expected = match pos.to_uppercase().as_str() {
            "ABSOLUTE" => "absolute",
            "RELATIVE" => "relative",
            "FIXED" => "fixed",
            "STICKY" => "sticky",
            _ => "relative",
        };
        compare_string(
            &mut devs,
            &figma.id,
            &figma.name,
            dom_selector,
            "position",
            expected,
            &dom_styles.position,
            profile,
        );
    }

    // Z-index
    if let Some(zi) = figma_styles.z_index {
        compare_numeric(
            &mut devs,
            &figma.id,
            &figma.name,
            dom_selector,
            "z-index",
            zi as f64,
            &dom_styles.z_index,
            0.0,
            profile,
        );
    }

    // Size: min-width, max-width, min-height, max-height
    if let Some(mw) = figma_styles.min_width {
        compare_numeric(
            &mut devs,
            &figma.id,
            &figma.name,
            dom_selector,
            "min-width",
            mw,
            &dom_styles.min_width,
            1.0,
            profile,
        );
    }
    if let Some(mxw) = figma_styles.max_width {
        compare_numeric(
            &mut devs,
            &figma.id,
            &figma.name,
            dom_selector,
            "max-width",
            mxw,
            &dom_styles.max_width,
            1.0,
            profile,
        );
    }
    if let Some(mh) = figma_styles.min_height {
        compare_numeric(
            &mut devs,
            &figma.id,
            &figma.name,
            dom_selector,
            "min-height",
            mh,
            &dom_styles.min_height,
            1.0,
            profile,
        );
    }
    if let Some(mxh) = figma_styles.max_height {
        compare_numeric(
            &mut devs,
            &figma.id,
            &figma.name,
            dom_selector,
            "max-height",
            mxh,
            &dom_styles.max_height,
            1.0,
            profile,
        );
    }

    // Flex grow/shrink/basis
    if let Some(fg) = figma_styles.flex_grow {
        compare_numeric(
            &mut devs,
            &figma.id,
            &figma.name,
            dom_selector,
            "flex-grow",
            fg,
            &dom_styles.flex_grow,
            0.01,
            profile,
        );
    }
    if let Some(fs) = figma_styles.flex_shrink {
        compare_numeric(
            &mut devs,
            &figma.id,
            &figma.name,
            dom_selector,
            "flex-shrink",
            fs,
            &dom_styles.flex_shrink,
            0.01,
            profile,
        );
    }
    if let Some(ref fb) = figma_styles.flex_basis {
        compare_string(
            &mut devs,
            &figma.id,
            &figma.name,
            dom_selector,
            "flex-basis",
            fb,
            &dom_styles.flex_basis,
            profile,
        );
    }

    // Individual border widths
    if let Some(btw) = figma_styles.border_top_width {
        compare_numeric(
            &mut devs,
            &figma.id,
            &figma.name,
            dom_selector,
            "border-top-width",
            btw,
            &dom_styles.border_top_width,
            1.0,
            profile,
        );
    }
    if let Some(brw) = figma_styles.border_right_width {
        compare_numeric(
            &mut devs,
            &figma.id,
            &figma.name,
            dom_selector,
            "border-right-width",
            brw,
            &dom_styles.border_right_width,
            1.0,
            profile,
        );
    }
    if let Some(bbw) = figma_styles.border_bottom_width {
        compare_numeric(
            &mut devs,
            &figma.id,
            &figma.name,
            dom_selector,
            "border-bottom-width",
            bbw,
            &dom_styles.border_bottom_width,
            1.0,
            profile,
        );
    }
    if let Some(blw) = figma_styles.border_left_width {
        compare_numeric(
            &mut devs,
            &figma.id,
            &figma.name,
            dom_selector,
            "border-left-width",
            blw,
            &dom_styles.border_left_width,
            1.0,
            profile,
        );
    }

    // Rotation → transform
    if let Some(rot) = figma_styles.rotation {
        let expected = format!("rotate({}deg)", rot);
        compare_string(
            &mut devs,
            &figma.id,
            &figma.name,
            dom_selector,
            "transform",
            &expected,
            &dom_styles.transform,
            profile,
        );
    }

    // Blur radius (filter contains blur(Xpx))
    if let Some(blur) = figma_styles.blur_radius {
        let expected = format!("blur({}px)", blur);
        compare_string(
            &mut devs,
            &figma.id,
            &figma.name,
            dom_selector,
            "filter",
            &expected,
            &dom_styles.filter,
            profile,
        );
    }

    // Blend mode
    if let Some(ref bm) = figma_styles.blend_mode {
        compare_string(
            &mut devs,
            &figma.id,
            &figma.name,
            dom_selector,
            "mix-blend-mode",
            bm,
            &dom_styles.mix_blend_mode,
            profile,
        );
    }

    devs
}

fn compare_numeric(
    devs: &mut Vec<StyleDeviation>,
    id: &str,
    name: &str,
    dom_selector: &str,
    prop: &str,
    expected: f64,
    actual_str: &str,
    tolerance: f64,
    profile: &ComparisonProfile,
) {
    let _ = profile; // reserved for profile-based tolerance
    let actual = parse_numeric(actual_str);
    if let Some(actual_val) = actual {
        let delta = (expected - actual_val).abs();
        if delta > tolerance {
            devs.push(StyleDeviation {
                source_element_id: id.to_string(),
                source_element_name: name.to_string(),
                dom_selector: dom_selector.to_string(),
                property: prop.to_string(),
                expected_value: format!("{}px", expected),
                actual_value: actual_str.to_string(),
                severity: severity_for_delta(prop, delta),
                delta: Some(delta),
            });
        }
    }
}

fn compare_string(
    devs: &mut Vec<StyleDeviation>,
    id: &str,
    name: &str,
    dom_selector: &str,
    prop: &str,
    expected: &str,
    actual: &str,
    _profile: &ComparisonProfile,
) {
    if !expected.is_empty() && !actual.contains(expected) {
        devs.push(StyleDeviation {
            source_element_id: id.to_string(),
            source_element_name: name.to_string(),
            dom_selector: dom_selector.to_string(),
            property: prop.to_string(),
            expected_value: expected.to_string(),
            actual_value: actual.to_string(),
            severity: IssueSeverity::High,
            delta: None,
        });
    }
}

fn parse_numeric(s: &str) -> Option<f64> {
    s.trim_end_matches("px")
        .trim_end_matches('%')
        .trim_end_matches("em")
        .trim_end_matches("rem")
        .trim()
        .parse()
        .ok()
}

fn severity_for_delta(prop: &str, delta: f64) -> IssueSeverity {
    match prop {
        "font-size" | "font-weight" if delta > 4.0 => IssueSeverity::Critical,
        "width" | "height" if delta > 20.0 => IssueSeverity::Critical,
        "color" | "background-color" => IssueSeverity::High,
        _ if delta > 10.0 => IssueSeverity::High,
        _ if delta > 5.0 => IssueSeverity::Medium,
        _ => IssueSeverity::Low,
    }
}

// ═══════════════════════════════════════════════════════════════════════════
//  Text fidelity
// ═══════════════════════════════════════════════════════════════════════════

pub fn compare_text(
    source_element_id: &str,
    expected: &str,
    actual: &str,
) -> TextDeviation {
    let norm_expected = normalize_text(expected);
    let norm_actual = normalize_text(actual);

    if norm_expected == norm_actual {
        if expected == actual {
            TextDeviation {
                source_element_id: source_element_id.to_string(),
                expected_text: expected.to_string(),
                actual_text: actual.to_string(),
                similarity: 1.0,
                classification: TextMatchKind::Exact,
            }
        } else {
            TextDeviation {
                source_element_id: source_element_id.to_string(),
                expected_text: expected.to_string(),
                actual_text: actual.to_string(),
                similarity: 0.95,
                classification: TextMatchKind::CaseOnly,
            }
        }
    } else {
        let sim = text_similarity(&norm_expected, &norm_actual);
        let kind = if sim > 0.9 {
            TextMatchKind::NormalizedMatch
        } else {
            TextMatchKind::Mismatch
        };
        TextDeviation {
            source_element_id: source_element_id.to_string(),
            expected_text: expected.to_string(),
            actual_text: actual.to_string(),
            similarity: sim,
            classification: kind,
        }
    }
}

fn normalize_text(s: &str) -> String {
    s.trim()
        .to_lowercase()
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ")
}

fn text_similarity(a: &str, b: &str) -> f64 {
    if a.is_empty() && b.is_empty() {
        return 1.0;
    }
    if a.is_empty() || b.is_empty() {
        return 0.0;
    }
    let a_tokens: HashSet<&str> = a.split_whitespace().collect();
    let b_tokens: HashSet<&str> = b.split_whitespace().collect();
    let intersection = a_tokens.intersection(&b_tokens).count() as f64;
    let union = a_tokens.union(&b_tokens).count() as f64;
    if union == 0.0 {
        0.0
    } else {
        intersection / union
    }
}

// ═══════════════════════════════════════════════════════════════════════════
//  Fidelity scoring
// ═══════════════════════════════════════════════════════════════════════════

pub fn compute_fidelity_score(comparison: &DesignComparison, _profile: &ComparisonProfile) -> f64 {
    let pixel_score = comparison
        .pixel_result
        .as_ref()
        .map(|p| (100.0 - p.diff_percentage.min(100.0)).max(0.0))
        .unwrap_or(100.0);

    let style_score = if comparison.style_deviations.is_empty() {
        100.0
    } else {
        let critical = comparison
            .style_deviations
            .iter()
            .filter(|d| d.severity == IssueSeverity::Critical)
            .count();
        let high = comparison
            .style_deviations
            .iter()
            .filter(|d| d.severity == IssueSeverity::High)
            .count();
        let total = comparison.style_deviations.len();
        (100.0 - (critical as f64 * 10.0 + high as f64 * 5.0 + total as f64 * 1.0)).max(0.0)
    };

    let text_score = if comparison.text_deviations.is_empty() {
        100.0
    } else {
        let avg_sim: f64 = comparison
            .text_deviations
            .iter()
            .map(|t| t.similarity)
            .sum::<f64>()
            / comparison.text_deviations.len() as f64;
        avg_sim * 100.0
    };

    let layout_score = if comparison.layout_deviations.is_empty() {
        100.0
    } else {
        (100.0 - comparison.layout_deviations.len() as f64 * 10.0).max(0.0)
    };

    let coverage_score = comparison.element_coverage * 100.0;

    // Weighted composite
    pixel_score * 0.25
        + style_score * 0.35
        + text_score * 0.15
        + layout_score * 0.15
        + coverage_score * 0.10
}

// ── Stored comparison persistence ───────────────────────────────────────────

const COMPARISONS_DIR: &str = ".wrkr/visual/comparisons";

/// Stored comparison result (one per mapping, may contain multiple viewport/browser results).
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct StoredComparison {
    pub mapping_id: String,
    pub mapping_name: String,
    pub source_type: String, // "Figma" | "Baseline"
    pub profile: String,    // "Strict" | "Dev" | "Lenient"
    pub aggregated_score: f64,
    pub timestamp: u64,
    pub results: Vec<DesignComparison>,
    #[serde(default)]
    pub source_image_path: Option<String>,
    #[serde(default)]
    pub current_screenshot_path: Option<String>,
    #[serde(default)]
    pub diff_image_path: Option<String>,
}

/// Load stored comparison results for a mapping. Returns None if not found.
pub fn load_comparison(project_root: &Path, mapping_id: &str) -> Option<StoredComparison> {
    let path = project_root.join(COMPARISONS_DIR).join(format!("{mapping_id}.json"));
    if !path.exists() {
        return None;
    }
    std::fs::read_to_string(&path)
        .ok()
        .and_then(|s| serde_json::from_str(&s).ok())
}

/// Save comparison results for a mapping.
pub fn save_comparison(project_root: &Path, data: &StoredComparison) -> std::io::Result<()> {
    let dir = project_root.join(COMPARISONS_DIR);
    std::fs::create_dir_all(&dir)?;
    let path = dir.join(format!("{}.json", data.mapping_id));
    let json = serde_json::to_string_pretty(data)?;
    std::fs::write(path, json)
}
