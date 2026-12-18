//! Animation and transition comparison — captures CSS transition properties from
//! live DOM, extracts Figma prototype transitions, compares timing/easing/keyframes.

use crate::design_compare::IssueSeverity;
use serde::{Deserialize, Serialize};

// ═══════════════════════════════════════════════════════════════════════════
//  CSS Transition Extraction
// ═══════════════════════════════════════════════════════════════════════════

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct CssTransition {
    pub property: String,
    pub duration_ms: f64,
    pub timing_function: String,
    pub delay_ms: f64,
}

/// Parse CSS transition shorthand or individual properties.
/// Input: computed style values for transition-property, transition-duration, etc.
pub fn parse_css_transitions(
    properties: &str,
    durations: &str,
    timings: &str,
    delays: &str,
) -> Vec<CssTransition> {
    let props: Vec<&str> = properties.split(',').map(|s| s.trim()).filter(|s| !s.is_empty() && *s != "none" && *s != "all").collect();
    let durs: Vec<f64> = durations.split(',').map(|s| parse_time_value(s.trim())).collect();
    let tfs: Vec<&str> = timings.split(',').map(|s| s.trim()).collect();
    let dels: Vec<f64> = delays.split(',').map(|s| parse_time_value(s.trim())).collect();

    props.iter().enumerate().map(|(i, prop)| {
        CssTransition {
            property: prop.to_string(),
            duration_ms: durs.get(i).or_else(|| durs.last()).copied().unwrap_or(0.0),
            timing_function: tfs.get(i).or_else(|| tfs.last()).copied().unwrap_or("ease").to_string(),
            delay_ms: dels.get(i).or_else(|| dels.last()).copied().unwrap_or(0.0),
        }
    }).collect()
}

fn parse_time_value(s: &str) -> f64 {
    let s = s.trim();
    if s.ends_with("ms") {
        s.trim_end_matches("ms").trim().parse().unwrap_or(0.0)
    } else if s.ends_with('s') {
        s.trim_end_matches('s').trim().parse::<f64>().unwrap_or(0.0) * 1000.0
    } else {
        s.parse().unwrap_or(0.0)
    }
}

// ═══════════════════════════════════════════════════════════════════════════
//  Figma Transition Extraction
// ═══════════════════════════════════════════════════════════════════════════

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct FigmaPrototypeTransition {
    pub trigger: String,
    pub action_type: String,
    pub transition_type: String,
    pub easing: String,
    pub duration_ms: f64,
    pub css_easing: String,
}

/// Convert Figma prototype transitions to comparable form.
pub fn normalize_figma_transitions(transitions: &[crate::visual::FigmaTransition]) -> Vec<FigmaPrototypeTransition> {
    transitions.iter().map(|t| {
        let css_easing = crate::design_compare::figma_easing_to_css(&t.easing, t.custom_bezier);
        FigmaPrototypeTransition {
            trigger: t.trigger.clone(),
            action_type: t.action_type.clone(),
            transition_type: t.transition_type.clone(),
            easing: t.easing.clone(),
            duration_ms: t.duration_ms,
            css_easing,
        }
    }).collect()
}

// ═══════════════════════════════════════════════════════════════════════════
//  Transition Comparison
// ═══════════════════════════════════════════════════════════════════════════

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct TransitionDeviation {
    pub element: String,
    pub kind: TransitionDeviationKind,
    pub severity: IssueSeverity,
    pub expected: String,
    pub actual: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub enum TransitionDeviationKind {
    DurationMismatch { expected_ms: f64, actual_ms: f64, delta_ms: f64 },
    EasingMismatch { expected: String, actual: String },
    MissingTransition { property: String },
    ExtraTransition { property: String },
    DelayMismatch { expected_ms: f64, actual_ms: f64 },
}

/// Compare Figma transitions against CSS transitions found in the DOM.
pub fn compare_transitions(
    figma_transitions: &[FigmaPrototypeTransition],
    css_transitions: &[CssTransition],
    element: &str,
    duration_tolerance_ms: f64,
) -> Vec<TransitionDeviation> {
    let mut devs = Vec::new();

    if figma_transitions.is_empty() && css_transitions.is_empty() {
        return devs;
    }

    // For each Figma transition that has a hover trigger (most common for visual testing)
    for ft in figma_transitions.iter().filter(|t| t.trigger == "ON_HOVER" || t.trigger == "ON_CLICK") {
        // Try to find a matching CSS transition
        let best_match = css_transitions.iter().min_by(|a, b| {
            let da = (a.duration_ms - ft.duration_ms).abs();
            let db = (b.duration_ms - ft.duration_ms).abs();
            da.partial_cmp(&db).unwrap_or(std::cmp::Ordering::Equal)
        });

        match best_match {
            Some(css) => {
                // Duration comparison
                let duration_delta = (css.duration_ms - ft.duration_ms).abs();
                if duration_delta > duration_tolerance_ms {
                    devs.push(TransitionDeviation {
                        element: element.to_string(),
                        kind: TransitionDeviationKind::DurationMismatch {
                            expected_ms: ft.duration_ms,
                            actual_ms: css.duration_ms,
                            delta_ms: duration_delta,
                        },
                        severity: if duration_delta > 200.0 { IssueSeverity::High } else { IssueSeverity::Medium },
                        expected: format!("{}ms", ft.duration_ms),
                        actual: format!("{}ms", css.duration_ms),
                    });
                }

                // Easing comparison
                if !easing_matches(&ft.css_easing, &css.timing_function) {
                    devs.push(TransitionDeviation {
                        element: element.to_string(),
                        kind: TransitionDeviationKind::EasingMismatch {
                            expected: ft.css_easing.clone(),
                            actual: css.timing_function.clone(),
                        },
                        severity: IssueSeverity::Medium,
                        expected: ft.css_easing.clone(),
                        actual: css.timing_function.clone(),
                    });
                }
            }
            None => {
                devs.push(TransitionDeviation {
                    element: element.to_string(),
                    kind: TransitionDeviationKind::MissingTransition { property: ft.transition_type.clone() },
                    severity: IssueSeverity::High,
                    expected: format!("{} {}ms {}", ft.transition_type, ft.duration_ms, ft.css_easing),
                    actual: "none".to_string(),
                });
            }
        }
    }

    devs
}

fn easing_matches(figma_css: &str, dom_css: &str) -> bool {
    let a = figma_css.trim().to_lowercase();
    let b = dom_css.trim().to_lowercase();
    if a == b { return true; }
    // Normalize common aliases
    let norm = |s: &str| -> String {
        match s {
            "ease" => "cubic-bezier(0.25, 0.1, 0.25, 1)".to_string(),
            "ease-in" => "cubic-bezier(0.42, 0, 1, 1)".to_string(),
            "ease-out" => "cubic-bezier(0, 0, 0.58, 1)".to_string(),
            "ease-in-out" => "cubic-bezier(0.42, 0, 0.58, 1)".to_string(),
            "linear" => "cubic-bezier(0, 0, 1, 1)".to_string(),
            other => other.to_string(),
        }
    };
    norm(&a) == norm(&b)
}

// ═══════════════════════════════════════════════════════════════════════════
//  Keyframe Capture Plan
// ═══════════════════════════════════════════════════════════════════════════

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct KeyframeCapturePoint {
    pub progress_pct: f64,
    pub delay_ms: f64,
}

/// Generate keyframe capture points for a transition.
/// Captures at 0%, 25%, 50%, 75%, 100% of the duration.
pub fn keyframe_capture_plan(duration_ms: f64) -> Vec<KeyframeCapturePoint> {
    vec![0.0, 0.25, 0.5, 0.75, 1.0].into_iter().map(|pct| {
        KeyframeCapturePoint {
            progress_pct: pct * 100.0,
            delay_ms: duration_ms * pct,
        }
    }).collect()
}

/// Compare two keyframe screenshots using pixel diff.
/// Returns diff percentage between expected and actual at each keyframe.
pub fn compare_keyframes(
    expected_frames: &[(f64, Vec<u8>)],
    actual_frames: &[(f64, Vec<u8>)],
    threshold: f64,
) -> Vec<KeyframeComparison> {
    expected_frames.iter().zip(actual_frames.iter())
        .map(|((pct, exp_png), (_, act_png))| {
            let diff = crate::visual::pixel_diff(exp_png, act_png, &crate::visual::DiffConfig {
                threshold,
                ..Default::default()
            });
            KeyframeComparison {
                progress_pct: *pct,
                diff_percentage: diff.as_ref().ok().map(|d| d.diff_percentage).unwrap_or(100.0),
                passed: diff.as_ref().ok().map(|d| d.passed).unwrap_or(false),
            }
        })
        .collect()
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct KeyframeComparison {
    pub progress_pct: f64,
    pub diff_percentage: f64,
    pub passed: bool,
}
