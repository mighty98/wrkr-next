//! Test Orchestrator — unified test generation across all testable surfaces.
//!
//! Dispatches to the appropriate generator based on surface type:
//!   - Logic (Function/Method) → contract_testgen + testgen
//!   - Component → uitestgen
//!   - Route → apitestgen
//!   - Config → schema_config validation tests
//!
//! All generation is deterministic. LLM is optional for test data enrichment only.
//!
//! BVA (Boundary Value Analysis) values are derived from function constraints when
//! source is available: e.g. `if x < 0 || x > 100 { return Err(...) }` yields
//! boundaries -1, 0, 1, 99, 100, 101 instead of generic 0, 42, MAX.

use crate::apitestgen::{self, ApiRoute, HttpMethod, ApiParam, ParamLocation};
use crate::cfg::{self, CmpOp, Constraint, ConstraintValue, Terminator, VarRef};
use crate::constraint_solver::{cfg_constraint_to_solver, Constraint as SolverConstraint};
use crate::contract_testgen::{self, ContractTestContext};
use crate::scenario::{
    BrowserAction, Expectation, HttpExpectation, ScenarioMeta, ScenarioStep, ScenarioValue,
    SetupStep, TargetInfo, TargetKind, TestScenario, TestType,
};
use crate::signature_parser::{ParamInfo, ParamType};
use crate::test_impact::{CoverageGap, GapKind, ImpactItem, SurfaceKind, SurfaceMetadata, TestAction, TestableSurface};
use crate::testgen::GeneratedTest;
use crate::uitestgen::{self, FormInfo, InteractiveElement, UiComponent};
use wrkr_core::symbol::Annotation;
use wrkr_parser::Language;
use std::collections::HashMap;
use std::path::Path;

/// Orchestration result: a set of generated test files.
#[derive(Debug, Clone)]
pub struct OrchestrationResult {
    pub generated_tests: Vec<GeneratedTest>,
    pub surfaces_covered: usize,
    pub test_count: usize,
}

// ── Derived BVA from function constraints ────────────────────────────────────

/// A boundary value derived from guard clauses and comparisons in the function body.
#[derive(Debug, Clone)]
pub struct DerivedBoundary {
    pub param_name: String,
    pub value: BoundaryValue,
    pub expected_behavior: ExpectedBehavior,
}

/// Concrete boundary value for test generation.
#[derive(Debug, Clone)]
pub enum BoundaryValue {
    Integer(i64),
    Float(f64),
    String(String),
    Bool(bool),
    Null,
    Empty,
}

/// Expected outcome when invoking the function with this boundary value.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ExpectedBehavior {
    ShouldSucceed,
    ShouldFail,
    ShouldPanic,
    Unknown,
}

/// Analyze the function body to extract boundary values from guard clauses and comparisons.
/// Returns boundaries ordered by param; use type-based BVA when this returns empty.
pub fn derive_bva_from_body(source: &str, lang: Language) -> Vec<DerivedBoundary> {
    let cfg = match cfg::build_cfg(source, lang) {
        Some(c) => c,
        None => return Vec::new(),
    };

    let params: std::collections::HashSet<String> = cfg.params.iter().cloned().collect();
    let mut boundaries = Vec::new();

    for block in &cfg.blocks {
        if let Terminator::Branch { condition, then_block, else_block, .. } = &block.terminator {
            let Some(ref constraint) = condition.constraint else { continue };

            let then_is_return = cfg.blocks.get(*then_block)
                .map_or(false, |b| matches!(b.terminator, Terminator::Return));
            let else_is_return = cfg.blocks.get(*else_block)
                .map_or(false, |b| matches!(b.terminator, Terminator::Return));

            if !then_is_return && !else_is_return {
                continue;
            }

            let return_block = if then_is_return { *then_block } else { *else_block };
            let has_error_return = cfg.blocks.get(return_block).map_or(false, |b| {
                for s in &b.stmts {
                    let text = &source[s.span.0..s.span.1.min(source.len())];
                    if is_error_return(text) {
                        return true;
                    }
                }
                false
            });

            // When condition is true → we take the branch. If branch returns error, condition=true means ShouldFail.
            let when_true_behavior = if has_error_return {
                ExpectedBehavior::ShouldFail
            } else {
                ExpectedBehavior::ShouldSucceed
            };
            let when_false_behavior = if has_error_return {
                ExpectedBehavior::ShouldSucceed
            } else {
                ExpectedBehavior::ShouldFail
            };

            extract_boundaries_from_constraint(
                constraint,
                &params,
                when_true_behavior,
                when_false_behavior,
                &mut boundaries,
            );
        }
    }

    dedup_derived_boundaries(&mut boundaries);

    let constraints: Vec<Constraint> = cfg.blocks.iter()
        .filter_map(|b| {
            if let Terminator::Branch { condition, .. } = &b.terminator {
                condition.constraint.clone()
            } else {
                None
            }
        })
        .collect();
    filter_infeasible_boundaries(&boundaries, &constraints, &cfg.params)
}

fn is_error_return(text: &str) -> bool {
    let t = text.trim();
    t.contains("Err(") || t.contains("return Err") || t.contains("raise ") || t.contains("throw ")
        || t.contains("panic!") || t.contains("return error") || t.contains("return Error")
}

fn extract_boundaries_from_constraint(
    constraint: &Constraint,
    params: &std::collections::HashSet<String>,
    when_true: ExpectedBehavior,
    when_false: ExpectedBehavior,
    out: &mut Vec<DerivedBoundary>,
) {
    match constraint {
        Constraint::Compare { var, op, value } => {
            let name = var.base_name();
            if !params.contains(name) {
                return;
            }
            let param = name.to_string();

            match (op, value) {
                (CmpOp::Lt, ConstraintValue::Int(n)) => {
                    out.push(DerivedBoundary {
                        param_name: param.clone(),
                        value: BoundaryValue::Integer(*n),
                        expected_behavior: when_false,
                    });
                    out.push(DerivedBoundary {
                        param_name: param.clone(),
                        value: BoundaryValue::Integer(n.saturating_sub(1)),
                        expected_behavior: when_true,
                    });
                    out.push(DerivedBoundary {
                        param_name: param,
                        value: BoundaryValue::Integer(n.saturating_add(1)),
                        expected_behavior: when_false,
                    });
                }
                (CmpOp::Le, ConstraintValue::Int(n)) => {
                    out.push(DerivedBoundary {
                        param_name: param.clone(),
                        value: BoundaryValue::Integer(*n),
                        expected_behavior: when_false,
                    });
                    out.push(DerivedBoundary {
                        param_name: param.clone(),
                        value: BoundaryValue::Integer(n.saturating_add(1)),
                        expected_behavior: when_true,
                    });
                    out.push(DerivedBoundary {
                        param_name: param,
                        value: BoundaryValue::Integer(n.saturating_sub(1)),
                        expected_behavior: when_false,
                    });
                }
                (CmpOp::Gt, ConstraintValue::Int(n)) => {
                    out.push(DerivedBoundary {
                        param_name: param.clone(),
                        value: BoundaryValue::Integer(*n),
                        expected_behavior: when_false,
                    });
                    out.push(DerivedBoundary {
                        param_name: param.clone(),
                        value: BoundaryValue::Integer(n.saturating_add(1)),
                        expected_behavior: when_true,
                    });
                    out.push(DerivedBoundary {
                        param_name: param,
                        value: BoundaryValue::Integer(n.saturating_sub(1)),
                        expected_behavior: when_false,
                    });
                }
                (CmpOp::Ge, ConstraintValue::Int(n)) => {
                    out.push(DerivedBoundary {
                        param_name: param.clone(),
                        value: BoundaryValue::Integer(*n),
                        expected_behavior: when_false,
                    });
                    out.push(DerivedBoundary {
                        param_name: param.clone(),
                        value: BoundaryValue::Integer(n.saturating_sub(1)),
                        expected_behavior: when_true,
                    });
                    out.push(DerivedBoundary {
                        param_name: param,
                        value: BoundaryValue::Integer(n.saturating_add(1)),
                        expected_behavior: when_false,
                    });
                }
                (CmpOp::Eq, ConstraintValue::Int(n)) => {
                    out.push(DerivedBoundary {
                        param_name: param.clone(),
                        value: BoundaryValue::Integer(*n),
                        expected_behavior: when_false,
                    });
                    out.push(DerivedBoundary {
                        param_name: param.clone(),
                        value: BoundaryValue::Integer(n.saturating_sub(1)),
                        expected_behavior: when_true,
                    });
                    out.push(DerivedBoundary {
                        param_name: param,
                        value: BoundaryValue::Integer(n.saturating_add(1)),
                        expected_behavior: when_true,
                    });
                }
                (CmpOp::Ne, ConstraintValue::Int(n)) => {
                    out.push(DerivedBoundary {
                        param_name: param.clone(),
                        value: BoundaryValue::Integer(*n),
                        expected_behavior: when_true,
                    });
                    out.push(DerivedBoundary {
                        param_name: param.clone(),
                        value: BoundaryValue::Integer(n.saturating_sub(1)),
                        expected_behavior: when_false,
                    });
                    out.push(DerivedBoundary {
                        param_name: param,
                        value: BoundaryValue::Integer(n.saturating_add(1)),
                        expected_behavior: when_false,
                    });
                }
                (_, ConstraintValue::Float(f)) => {
                    out.push(DerivedBoundary {
                        param_name: param.clone(),
                        value: BoundaryValue::Float(*f),
                        expected_behavior: when_false,
                    });
                    out.push(DerivedBoundary {
                        param_name: param.clone(),
                        value: BoundaryValue::Float(f - 1.0),
                        expected_behavior: when_true,
                    });
                    out.push(DerivedBoundary {
                        param_name: param,
                        value: BoundaryValue::Float(f + 1.0),
                        expected_behavior: when_true,
                    });
                }
                (CmpOp::Eq, ConstraintValue::Str(s)) => {
                    out.push(DerivedBoundary {
                        param_name: param.clone(),
                        value: BoundaryValue::String(s.clone()),
                        expected_behavior: when_false,
                    });
                    let len = s.len();
                    if len > 0 {
                        out.push(DerivedBoundary {
                            param_name: param.clone(),
                            value: BoundaryValue::String(s.chars().take(len - 1).collect()),
                            expected_behavior: when_true,
                        });
                    }
                    out.push(DerivedBoundary {
                        param_name: param,
                        value: BoundaryValue::String(format!("{}x", s)),
                        expected_behavior: when_true,
                    });
                }
                (_, ConstraintValue::Str(s)) => {
                    out.push(DerivedBoundary {
                        param_name: param.clone(),
                        value: BoundaryValue::String(s.clone()),
                        expected_behavior: ExpectedBehavior::Unknown,
                    });
                    out.push(DerivedBoundary {
                        param_name: param,
                        value: BoundaryValue::Empty,
                        expected_behavior: ExpectedBehavior::Unknown,
                    });
                }
                (_, ConstraintValue::Bool(b)) => {
                    out.push(DerivedBoundary {
                        param_name: param.clone(),
                        value: BoundaryValue::Bool(*b),
                        expected_behavior: when_false,
                    });
                    out.push(DerivedBoundary {
                        param_name: param,
                        value: BoundaryValue::Bool(!b),
                        expected_behavior: when_true,
                    });
                }
                (_, ConstraintValue::Null) => {
                    out.push(DerivedBoundary {
                        param_name: param.clone(),
                        value: BoundaryValue::Null,
                        expected_behavior: when_true,
                    });
                    out.push(DerivedBoundary {
                        param_name: param,
                        value: BoundaryValue::Empty,
                        expected_behavior: when_false,
                    });
                }
                _ => {}
            }
        }
        Constraint::NotNull(var) => {
            let name = var.base_name();
            if params.contains(name) {
                out.push(DerivedBoundary {
                    param_name: name.to_string(),
                    value: BoundaryValue::Null,
                    expected_behavior: ExpectedBehavior::ShouldFail,
                });
            }
        }
        Constraint::NonEmpty(var) => {
            let name = var.base_name();
            if params.contains(name) {
                out.push(DerivedBoundary {
                    param_name: name.to_string(),
                    value: BoundaryValue::Empty,
                    expected_behavior: ExpectedBehavior::ShouldFail,
                });
            }
        }
        Constraint::And(a, b) => {
            extract_boundaries_from_constraint(a, params, when_true, when_false, out);
            extract_boundaries_from_constraint(b, params, when_true, when_false, out);
        }
        Constraint::Or(a, b) => {
            if let Some((param, min, max)) = extract_or_range(a, b, params) {
                for v in [min.saturating_sub(1), min, min.saturating_add(1), max.saturating_sub(1), max, max.saturating_add(1)] {
                    if v >= min.saturating_sub(1) && v <= max.saturating_add(1) {
                        let succeeds = v >= min && v <= max;
                        out.push(DerivedBoundary {
                            param_name: param.clone(),
                            value: BoundaryValue::Integer(v),
                            expected_behavior: if succeeds {
                                ExpectedBehavior::ShouldSucceed
                            } else {
                                ExpectedBehavior::ShouldFail
                            },
                        });
                    }
                }
            } else {
                extract_boundaries_from_constraint(a, params, when_true, when_false, out);
                extract_boundaries_from_constraint(b, params, when_true, when_false, out);
            }
        }
        Constraint::Not(inner) => {
            extract_boundaries_from_constraint(
                inner,
                params,
                when_false,
                when_true,
                out,
            );
        }
        _ => {}
    }
}

fn extract_or_range(
    a: &Constraint,
    b: &Constraint,
    params: &std::collections::HashSet<String>,
) -> Option<(String, i64, i64)> {
    fn bounds_from_cmp(c: &Constraint, params: &std::collections::HashSet<String>) -> Option<(String, Option<i64>, Option<i64>)> {
        match c {
            Constraint::Compare { var, op, value } => {
                let name = var.base_name();
                if !params.contains(name) {
                    return None;
                }
                let param = name.to_string();
                match (op, value) {
                    (CmpOp::Lt, ConstraintValue::Int(n)) => Some((param, Some(*n), None)),
                    (CmpOp::Le, ConstraintValue::Int(n)) => Some((param, Some(n.saturating_add(1)), None)),
                    (CmpOp::Gt, ConstraintValue::Int(n)) => Some((param, None, Some(*n))),
                    (CmpOp::Ge, ConstraintValue::Int(n)) => Some((param, None, Some(n.saturating_sub(1)))),
                    _ => None,
                }
            }
            _ => None,
        }
    }
    let left = bounds_from_cmp(a, params)?;
    let right = bounds_from_cmp(b, params)?;
    if left.0 != right.0 {
        return None;
    }
    let min = [left.1, right.1].into_iter().flatten().max()?;
    let max = [left.2, right.2].into_iter().flatten().min()?;
    if min <= max {
        Some((left.0, min, max))
    } else {
        None
    }
}

fn dedup_derived_boundaries(boundaries: &mut Vec<DerivedBoundary>) {
    let mut seen = std::collections::HashSet::new();
    boundaries.retain(|b| {
        let key = (b.param_name.clone(), format!("{:?}", b.value));
        seen.insert(key)
    });
}

/// Filter boundaries using the constraint solver: skip values the solver says are infeasible.
fn filter_infeasible_boundaries(
    boundaries: &[DerivedBoundary],
    constraints: &[Constraint],
    params: &[String],
) -> Vec<DerivedBoundary> {
    let varref_name = |v: &VarRef| v.canonical();
    let solver_constraints: Vec<SolverConstraint> = constraints
        .iter()
        .filter_map(|c| cfg_constraint_to_solver(c, &varref_name))
        .collect();
    if solver_constraints.is_empty() {
        return boundaries.to_vec();
    }

    let mut out = Vec::new();
    for b in boundaries {
        let val = match &b.value {
            BoundaryValue::Integer(i) => *i,
            _ => continue,
        };
        let mut model = HashMap::new();
        for p in params {
            model.insert(p.clone(), 0i64);
        }
        model.insert(b.param_name.clone(), val);

        let valid = validate_model_against_constraints(&model, &solver_constraints);
        if valid || b.expected_behavior == ExpectedBehavior::ShouldFail {
            out.push(b.clone());
        }
    }
    out
}

fn validate_model_against_constraints(
    model: &HashMap<String, i64>,
    constraints: &[SolverConstraint],
) -> bool {
    use crate::constraint_solver::CmpOp;
    for c in constraints {
        if let SolverConstraint::Linear { coeffs, op, rhs } = c {
            let sum: i64 = coeffs.iter().map(|(n, k)| model.get(n).copied().unwrap_or(0) * k).sum();
            let ok = match op {
                CmpOp::Eq => sum == *rhs,
                CmpOp::Ne => sum != *rhs,
                CmpOp::Lt => sum < *rhs,
                CmpOp::Le => sum <= *rhs,
                CmpOp::Gt => sum > *rhs,
                CmpOp::Ge => sum >= *rhs,
            };
            if !ok {
                return false;
            }
        }
    }
    true
}

/// Generate tests for all gaps in the coverage analysis.
pub fn generate_tests_for_gaps(
    gaps: &[CoverageGap],
    base_url: Option<&str>,
) -> OrchestrationResult {
    let mut all_tests = Vec::new();
    let mut covered = 0;

    for gap in gaps {
        if !matches!(gap.gap_kind, GapKind::Untested | GapKind::MissingApiTest | GapKind::MissingE2E | GapKind::MissingA11y | GapKind::MissingSecurityTest) {
            continue;
        }

        if let Some(tests) = generate_for_surface(&gap.surface, base_url) {
            covered += 1;
            all_tests.extend(tests);
        }
    }

    let test_count = all_tests.iter().map(|t| t.test_count).sum();
    OrchestrationResult {
        generated_tests: all_tests,
        surfaces_covered: covered,
        test_count,
    }
}

/// Generate tests for all impacted items that need new tests.
pub fn generate_tests_for_impact(
    items: &[ImpactItem],
    base_url: Option<&str>,
) -> OrchestrationResult {
    let mut all_tests = Vec::new();
    let mut covered = 0;

    for item in items {
        if item.action != TestAction::GenerateNew {
            continue;
        }
        if let Some(tests) = generate_for_surface(&item.surface, base_url) {
            covered += 1;
            all_tests.extend(tests);
        }
    }

    let test_count = all_tests.iter().map(|t| t.test_count).sum();
    OrchestrationResult {
        generated_tests: all_tests,
        surfaces_covered: covered,
        test_count,
    }
}

/// Generate tests for a single surface based on its kind.
pub fn generate_for_surface(
    surface: &TestableSurface,
    base_url: Option<&str>,
) -> Option<Vec<GeneratedTest>> {
    let lang = Language::from_path(Path::new(&surface.file_path))?;

    match surface.kind {
        SurfaceKind::Function | SurfaceKind::Method => {
            generate_logic_tests(surface, lang)
        }
        SurfaceKind::Component => {
            generate_component_tests(surface, lang, base_url.unwrap_or("http://localhost:3000"))
        }
        SurfaceKind::Route => {
            generate_route_tests(surface, lang)
        }
        SurfaceKind::ConfigEntry => {
            generate_config_tests(surface, lang)
        }
        SurfaceKind::Migration => {
            generate_migration_tests(surface, lang)
        }
    }
}

/// Try to load source code for a surface (best-effort; may fail for relative paths).
fn load_source_for_surface(surface: &TestableSurface) -> Option<String> {
    std::fs::read_to_string(&surface.file_path).ok()
}

/// Generate unit tests for a function/method surface.
fn generate_logic_tests(surface: &TestableSurface, lang: Language) -> Option<Vec<GeneratedTest>> {
    let SurfaceMetadata::Logic { param_count, param_types, has_error_return, .. } = &surface.metadata else {
        return None;
    };

    let fn_name = &surface.name;
    let file_path = &surface.file_path;

    let derived_bounds = load_source_for_surface(surface)
        .and_then(|source| {
            let bounds = derive_bva_from_body(&source, lang);
            if bounds.is_empty() { None } else { Some(bounds) }
        });

    let base = file_path.rsplit_once('.').map(|(b, _)| b).unwrap_or(file_path);
    let ext = match lang {
        Language::Rust => "rs",
        Language::Python => "py",
        Language::TypeScript | Language::Tsx => "ts",
        Language::Go => "go",
        Language::Java => "java",
        _ => "txt",
    };
    let test_path = format!("{}_test.{}", base, ext);

    let content = match lang {
        Language::Rust => generate_rust_logic_test(fn_name, *param_count, param_types, *has_error_return, derived_bounds.as_deref()),
        Language::Python => generate_python_logic_test(fn_name, *param_count, param_types, *has_error_return, derived_bounds.as_deref()),
        Language::TypeScript | Language::Tsx => generate_ts_logic_test(fn_name, file_path, *param_count, param_types, *has_error_return, derived_bounds.as_deref()),
        Language::Go => generate_go_logic_test(fn_name, *param_count, param_types, *has_error_return, derived_bounds.as_deref()),
        Language::Java => generate_java_logic_test(fn_name, *param_count, param_types, *has_error_return, derived_bounds.as_deref()),
        _ => return None,
    };

    let test_count = content.matches("fn test_").count()
        + content.matches("def test_").count()
        + content.matches("it('").count()
        + content.matches("it(\"").count()
        + content.matches("func Test").count()
        + content.matches("@Test").count();

    Some(vec![GeneratedTest {
        file_path: test_path,
        content,
        lang,
        test_count: test_count.max(1),
        covers_crashes: false,
    }])
}

/// Format a boundary value as a Rust literal.
fn format_boundary_rust(bv: &BoundaryValue, _pt: &ParamType) -> Option<String> {
    match bv {
        BoundaryValue::Integer(i) => Some(i.to_string()),
        BoundaryValue::Float(f) => Some(format!("{f}")),
        BoundaryValue::String(s) => Some(format!("\"{}\"", s.escape_default())),
        BoundaryValue::Bool(b) => Some(if *b { "true" } else { "false" }.to_string()),
        BoundaryValue::Null => Some("None".to_string()),
        BoundaryValue::Empty => Some("\"\"".to_string()),
    }
}

/// Generate args string: for param at vary_idx use boundary value, else use type-based valid.
fn bva_args_with_override_rust(
    param_types: &[ParamInfo],
    vary_idx: usize,
    override_val: &str,
) -> String {
    param_types
        .iter()
        .enumerate()
        .map(|(i, p)| {
            if i == vary_idx {
                override_val.to_string()
            } else {
                bva_value_rust(&p.param_type, BvaVariant::Valid).to_string()
            }
        })
        .collect::<Vec<_>>()
        .join(", ")
}

/// Generate Rust tests with boundary value analysis and real assertions.
fn generate_rust_logic_test(
    fn_name: &str,
    param_count: u16,
    param_types: &[ParamInfo],
    has_error: bool,
    derived_bounds: Option<&[DerivedBoundary]>,
) -> String {
    let mut out = format!("#[cfg(test)]\nmod {fn_name}_tests {{\n    use super::*;\n\n");

    // Happy path with real assertions
    out.push_str(&format!("    #[test]\n    fn test_{fn_name}_returns_without_panic() {{\n"));
    out.push_str(&format!("        let result = {fn_name}({});\n", bva_values_rust(param_count, param_types, BvaVariant::Valid)));
    if has_error {
        out.push_str("        assert!(result.is_ok(), \"expected Ok for valid input, got {{:?}}\", result.err());\n");
    }
    out.push_str("    }}\n\n");

    if let Some(bounds) = derived_bounds {
        for (idx, b) in bounds.iter().enumerate() {
            let param_idx = param_types.iter().position(|p| p.name == b.param_name);
            let Some(param_idx) = param_idx else { continue };
            let Some(val_str) = format_boundary_rust(&b.value, &param_types[param_idx].param_type) else { continue };
            let args = bva_args_with_override_rust(param_types, param_idx, &val_str);
            let safe_param: String = b.param_name.chars().map(|c| if c.is_ascii_alphanumeric() { c } else { '_' }).collect();
            let test_name = format!("{}_{}_b{}", fn_name, safe_param, idx);
            match b.expected_behavior {
                ExpectedBehavior::ShouldSucceed => {
                    out.push_str(&format!("    #[test]\n    fn test_{test_name}_succeeds() {{\n"));
                    out.push_str(&format!("        let result = {fn_name}({args});\n"));
                    if has_error {
                        out.push_str(&format!("        assert!(result.is_ok(), \"expected Ok for {}={} boundary\", result.err());\n", b.param_name, val_str));
                    }
                    out.push_str("    }\n\n");
                }
                ExpectedBehavior::ShouldFail => {
                    out.push_str(&format!("    #[test]\n    fn test_{test_name}_fails() {{\n"));
                    out.push_str(&format!("        let result = {fn_name}({args});\n"));
                    if has_error {
                        out.push_str(&format!("        assert!(result.is_err(), \"expected Err for {}={} boundary\");\n", b.param_name, val_str));
                    } else {
                        out.push_str(&format!("        let _ = std::panic::catch_unwind(|| {{ let _ = {fn_name}({args}); }});\n"));
                    }
                    out.push_str("    }\n\n");
                }
                _ => {}
            }
        }
    } else {
        // Fallback: type-based BVA
        out.push_str(&format!("    #[test]\n    fn test_{fn_name}_boundary_zero() {{\n"));
        out.push_str(&format!("        let result = std::panic::catch_unwind(|| {fn_name}({}));\n", bva_values_rust(param_count, param_types, BvaVariant::Zero)));
        out.push_str("        assert!(result.is_ok(), \"should not panic on zero/empty boundary input\");\n");
        out.push_str("    }}\n\n");

        out.push_str(&format!("    #[test]\n    fn test_{fn_name}_boundary_max() {{\n"));
        out.push_str(&format!("        let result = std::panic::catch_unwind(|| {fn_name}({}));\n", bva_values_rust(param_count, param_types, BvaVariant::Max)));
        out.push_str("        assert!(result.is_ok(), \"should not panic on large boundary input\");\n");
        out.push_str("    }}\n\n");

        out.push_str(&format!("    #[test]\n    fn test_{fn_name}_negative_boundary() {{\n"));
        out.push_str(&format!("        let result = std::panic::catch_unwind(|| {fn_name}({}));\n", bva_values_rust(param_count, param_types, BvaVariant::Negative)));
        out.push_str("        assert!(result.is_ok(), \"should not panic on negative boundary input\");\n");
        out.push_str("    }}\n\n");
    }

    if has_error {
        out.push_str(&format!("    #[test]\n    fn test_{fn_name}_error_returns_err() {{\n"));
        out.push_str(&format!("        let result = {fn_name}({});\n", bva_values_rust(param_count, param_types, BvaVariant::Invalid)));
        out.push_str("        assert!(result.is_err(), \"expected Err for invalid input, got Ok\");\n");
        out.push_str("    }}\n\n");
    }

    out.push_str("}}\n");
    out
}

fn format_boundary_python(bv: &BoundaryValue, _pt: &ParamType) -> Option<String> {
    match bv {
        BoundaryValue::Integer(i) => Some(i.to_string()),
        BoundaryValue::Float(f) => Some(format!("{f}")),
        BoundaryValue::String(s) => Some(format!("\"{}\"", s.replace('\\', r#"\\"#).replace('"', r#"\""#))),
        BoundaryValue::Bool(b) => Some(if *b { "True" } else { "False" }.to_string()),
        BoundaryValue::Null => Some("None".to_string()),
        BoundaryValue::Empty => Some("\"\"".to_string()),
    }
}

fn generate_python_logic_test(
    fn_name: &str,
    param_count: u16,
    param_types: &[ParamInfo],
    has_error: bool,
    derived_bounds: Option<&[DerivedBoundary]>,
) -> String {
    let mut out = String::from("import pytest\n\n");

    out.push_str(&format!("class Test{cap}:\n", cap = capitalize(fn_name)));

    // Happy path
    out.push_str(&format!("    def test_{fn_name}_valid_input(self):\n"));
    out.push_str(&format!("        result = {fn_name}({})\n", bva_values_python(param_count, param_types, BvaVariant::Valid)));
    out.push_str("        assert result is not None, \"valid input should return a value\"\n\n");

    if let Some(bounds) = derived_bounds {
        for (idx, b) in bounds.iter().enumerate() {
            let param_idx = param_types.iter().position(|p| p.name == b.param_name);
            let Some(param_idx) = param_idx else { continue };
            let Some(val_str) = format_boundary_python(&b.value, &param_types[param_idx].param_type) else { continue };
            let args = param_types.iter().enumerate().map(|(i, p)| {
                if i == param_idx { val_str.clone() } else { bva_value_python(&p.param_type, BvaVariant::Valid).to_string() }
            }).collect::<Vec<_>>().join(", ");
            let safe_param: String = b.param_name.chars().map(|c| if c.is_ascii_alphanumeric() { c } else { '_' }).collect();
            match b.expected_behavior {
                ExpectedBehavior::ShouldSucceed => {
                    out.push_str(&format!("    def test_{fn_name}_{safe_param}_b{idx}_succeeds(self):\n"));
                    out.push_str(&format!("        result = {fn_name}({args})\n"));
                    out.push_str("        assert result is not None\n\n");
                }
                ExpectedBehavior::ShouldFail => {
                    out.push_str(&format!("    def test_{fn_name}_{safe_param}_b{idx}_fails(self):\n"));
                    out.push_str(&format!("        with pytest.raises((TypeError, ValueError, AttributeError, Exception)):\n"));
                    out.push_str(&format!("            {fn_name}({args})\n\n"));
                }
                _ => {}
            }
        }
    } else {
        out.push_str(&format!("    def test_{fn_name}_boundary_empty(self):\n"));
        out.push_str(&format!("        result = {fn_name}({})\n", bva_values_python(param_count, param_types, BvaVariant::Zero)));
        out.push_str("        assert result is not None or result == 0 or result == [] or result == {{}}, \\\n");
        out.push_str("            \"empty/zero input should return a defined value\"\n\n");

        out.push_str(&format!("    def test_{fn_name}_boundary_large(self):\n"));
        out.push_str(&format!("        result = {fn_name}({})\n", bva_values_python(param_count, param_types, BvaVariant::Max)));
        out.push_str("        assert result is not None, \"large input should not crash\"\n\n");
    }

    if has_error {
        out.push_str(&format!("    def test_{fn_name}_rejects_none(self):\n"));
        out.push_str(&format!("        with pytest.raises((TypeError, ValueError, AttributeError, Exception)):\n"));
        out.push_str(&format!("            {fn_name}({})\n\n", bva_values_python(param_count, param_types, BvaVariant::None)));
    }

    out.push_str(&format!("    def test_{fn_name}_type_confusion(self):\n"));
    out.push_str("        invalid_types = [None, [], {{}}, set(), object(), lambda: None]\n");
    out.push_str("        for val in invalid_types:\n");
    out.push_str(&format!("            try:\n                {fn_name}(val)\n            except (TypeError, ValueError, AttributeError):\n                pass  # expected rejection\n"));
    out
}

fn format_boundary_ts(bv: &BoundaryValue, _pt: &ParamType) -> Option<String> {
    match bv {
        BoundaryValue::Integer(i) => Some(i.to_string()),
        BoundaryValue::Float(f) => Some(format!("{f}")),
        BoundaryValue::String(s) => Some(format!("'{}'", s.replace('\\', r#"\\"#).replace('\'', r#"\'"#))),
        BoundaryValue::Bool(b) => Some(if *b { "true" } else { "false" }.to_string()),
        BoundaryValue::Null => Some("null as any".to_string()),
        BoundaryValue::Empty => Some("''".to_string()),
    }
}

fn generate_ts_logic_test(
    fn_name: &str,
    file_path: &str,
    param_count: u16,
    param_types: &[ParamInfo],
    has_error: bool,
    derived_bounds: Option<&[DerivedBoundary]>,
) -> String {
    let import_path = file_path.replace(".ts", "").replace(".tsx", "");
    let mut out = format!("import {{ {fn_name} }} from './{import_path}';\n\n");
    out.push_str(&format!("describe('{fn_name}', () => {{\n"));

    out.push_str("  it('returns a defined value for valid input', () => {\n");
    out.push_str(&format!("    const result = {fn_name}({});\n", bva_values_ts(param_count, param_types, BvaVariant::Valid)));
    out.push_str("    expect(result).toBeDefined();\n");
    out.push_str("    expect(result).not.toBeNull();\n");
    out.push_str("  });\n\n");

    if let Some(bounds) = derived_bounds {
        for (idx, b) in bounds.iter().enumerate() {
            let param_idx = param_types.iter().position(|p| p.name == b.param_name);
            let Some(param_idx) = param_idx else { continue };
            let Some(val_str) = format_boundary_ts(&b.value, &param_types[param_idx].param_type) else { continue };
            let args = param_types.iter().enumerate().map(|(i, p)| {
                if i == param_idx { val_str.clone() } else { bva_value_ts(&p.param_type, BvaVariant::Valid).to_string() }
            }).collect::<Vec<_>>().join(", ");
            let safe_param: String = b.param_name.chars().map(|c| if c.is_ascii_alphanumeric() { c } else { '_' }).collect();
            match b.expected_behavior {
                ExpectedBehavior::ShouldSucceed => {
                    out.push_str(&format!("  it('{}_{}_b{} succeeds', () => {{\n", fn_name, safe_param, idx));
                    out.push_str(&format!("    expect(() => {fn_name}({args})).not.toThrow();\n"));
                    out.push_str("  });\n\n");
                }
                ExpectedBehavior::ShouldFail => {
                    out.push_str(&format!("  it('{}_{}_b{} fails', () => {{\n", fn_name, safe_param, idx));
                    out.push_str(&format!("    expect(() => {fn_name}({args})).toThrow();\n"));
                    out.push_str("  });\n\n");
                }
                _ => {}
            }
        }
    } else {
        out.push_str("  it('handles zero/empty boundary without throwing', () => {\n");
        out.push_str(&format!("    expect(() => {fn_name}({})).not.toThrow();\n", bva_values_ts(param_count, param_types, BvaVariant::Zero)));
        out.push_str("  });\n\n");

        out.push_str("  it('handles large boundary values', () => {\n");
        out.push_str(&format!("    expect(() => {fn_name}({})).not.toThrow();\n", bva_values_ts(param_count, param_types, BvaVariant::Max)));
        out.push_str("  });\n\n");

        out.push_str("  it('handles negative boundary values', () => {\n");
        out.push_str(&format!("    expect(() => {fn_name}({})).not.toThrow();\n", bva_values_ts(param_count, param_types, BvaVariant::Negative)));
        out.push_str("  });\n\n");
    }

    if has_error {
        // Error path: null/undefined must throw
        out.push_str("  it('throws on null input', () => {\n");
        out.push_str(&format!("    expect(() => {fn_name}({})).toThrow();\n", bva_values_ts(param_count, param_types, BvaVariant::Null)));
        out.push_str("  });\n\n");

        out.push_str("  it('throws on undefined input', () => {\n");
        out.push_str(&format!("    expect(() => {fn_name}({})).toThrow();\n", bva_values_ts(param_count, param_types, BvaVariant::Undefined)));
        out.push_str("  });\n\n");
    }

    // Type confusion
    out.push_str("  it('rejects invalid types', () => {\n");
    out.push_str("    const invalid = [NaN, Infinity, -Infinity, Symbol('x'), {}, []];\n");
    out.push_str("    for (const val of invalid) {\n");
    out.push_str(&format!("      try {{ {fn_name}(val as any); }} catch (e) {{\n"));
    out.push_str("        expect(e).toBeDefined();\n");
    out.push_str("      }\n");
    out.push_str("    }\n");
    out.push_str("  });\n");
    out.push_str("});\n");
    out
}

fn format_boundary_go(bv: &BoundaryValue, _pt: &ParamType) -> Option<String> {
    match bv {
        BoundaryValue::Integer(i) => Some(i.to_string()),
        BoundaryValue::Float(f) => Some(format!("{f}")),
        BoundaryValue::String(s) => Some(format!("\"{}\"", s.replace('\\', r#"\\"#).replace('"', r#"\""#))),
        BoundaryValue::Bool(b) => Some(if *b { "true" } else { "false" }.to_string()),
        BoundaryValue::Null => Some("nil".to_string()),
        BoundaryValue::Empty => Some("\"\"".to_string()),
    }
}

fn generate_go_logic_test(
    fn_name: &str,
    param_count: u16,
    param_types: &[ParamInfo],
    has_error: bool,
    derived_bounds: Option<&[DerivedBoundary]>,
) -> String {
    let cap = capitalize(fn_name);
    let mut out = format!("package main\n\nimport (\n\t\"testing\"\n)\n\n");

    out.push_str(&format!("func Test{cap}ValidInput(t *testing.T) {{\n"));
    out.push_str(&format!("\tresult := {fn_name}({})\n", bva_values_go(param_count, param_types, BvaVariant::Valid)));
    out.push_str("\tif result == nil {\n\t\tt.Error(\"expected non-nil result for valid input\")\n\t}\n");
    out.push_str("}\n\n");

    if let Some(bounds) = derived_bounds {
        for (idx, b) in bounds.iter().enumerate() {
            let param_idx = param_types.iter().position(|p| p.name == b.param_name);
            let Some(param_idx) = param_idx else { continue };
            let Some(val_str) = format_boundary_go(&b.value, &param_types[param_idx].param_type) else { continue };
            let args = param_types.iter().enumerate().map(|(i, p)| {
                if i == param_idx { val_str.clone() } else { bva_value_go(&p.param_type, BvaVariant::Valid).to_string() }
            }).collect::<Vec<_>>().join(", ");
            let safe_param: String = b.param_name.chars().map(|c| if c.is_ascii_alphanumeric() { c } else { '_' }).collect();
            let cap_param = capitalize(&safe_param);
            match b.expected_behavior {
                ExpectedBehavior::ShouldSucceed => {
                    out.push_str(&format!("func Test{cap}{cap_param}B{idx}Succeeds(t *testing.T) {{\n"));
                    out.push_str(&format!("\t_ = {fn_name}({args})\n"));
                    out.push_str("}\n\n");
                }
                ExpectedBehavior::ShouldFail => {
                    out.push_str(&format!("func Test{cap}{cap_param}B{idx}Fails(t *testing.T) {{\n"));
                    out.push_str(&format!("\t_, err := {fn_name}({args})\n"));
                    out.push_str("\tif err == nil {\n\t\tt.Error(\"expected error for boundary\")\n\t}\n");
                    out.push_str("}\n\n");
                }
                _ => {}
            }
        }
    } else {
        out.push_str(&format!("func Test{cap}BoundaryZero(t *testing.T) {{\n"));
        out.push_str("\tdefer func() {\n\t\tif r := recover(); r != nil {\n\t\t\tt.Errorf(\"panicked on zero boundary: %v\", r)\n\t\t}\n\t}()\n");
        out.push_str(&format!("\t_ = {fn_name}({})\n", bva_values_go(param_count, param_types, BvaVariant::Zero)));
        out.push_str("}\n\n");

        out.push_str(&format!("func Test{cap}BoundaryMax(t *testing.T) {{\n"));
        out.push_str("\tdefer func() {\n\t\tif r := recover(); r != nil {\n\t\t\tt.Errorf(\"panicked on max boundary: %v\", r)\n\t\t}\n\t}()\n");
        out.push_str(&format!("\t_ = {fn_name}({})\n", bva_values_go(param_count, param_types, BvaVariant::Max)));
        out.push_str("}\n\n");
    }

    if has_error {
        out.push_str(&format!("func Test{cap}ErrorPath(t *testing.T) {{\n"));
        out.push_str(&format!("\t_, err := {fn_name}({})\n", bva_values_go(param_count, param_types, BvaVariant::Invalid)));
        out.push_str("\tif err == nil {\n\t\tt.Error(\"expected error for invalid input, got nil\")\n\t}\n");
        out.push_str("}\n");
    }
    out
}

fn format_boundary_java(bv: &BoundaryValue, _pt: &ParamType) -> Option<String> {
    match bv {
        BoundaryValue::Integer(i) => Some(i.to_string()),
        BoundaryValue::Float(f) => Some(format!("{f}")),
        BoundaryValue::String(s) => Some(format!("\"{}\"", s.replace('\\', r#"\\"#).replace('"', r#"\""#))),
        BoundaryValue::Bool(b) => Some(if *b { "true" } else { "false" }.to_string()),
        BoundaryValue::Null => Some("null".to_string()),
        BoundaryValue::Empty => Some("\"\"".to_string()),
    }
}

fn generate_java_logic_test(
    fn_name: &str,
    param_count: u16,
    param_types: &[ParamInfo],
    has_error: bool,
    derived_bounds: Option<&[DerivedBoundary]>,
) -> String {
    let cap = capitalize(fn_name);
    let class_name = format!("{cap}Test");
    let mut out = format!("import org.junit.jupiter.api.Test;\nimport org.junit.jupiter.api.DisplayName;\nimport static org.junit.jupiter.api.Assertions.*;\n\nclass {class_name} {{\n\n");

    out.push_str(&format!("    @Test\n    @DisplayName(\"{fn_name} returns non-null for valid input\")\n"));
    out.push_str(&format!("    void test{cap}ValidInput() {{\n"));
    out.push_str(&format!("        var result = {fn_name}({});\n", bva_values_java(param_count, param_types, BvaVariant::Valid)));
    out.push_str("        assertNotNull(result, \"valid input must produce non-null result\");\n");
    out.push_str("    }\n\n");

    if let Some(bounds) = derived_bounds {
        for (idx, b) in bounds.iter().enumerate() {
            let param_idx = param_types.iter().position(|p| p.name == b.param_name);
            let Some(param_idx) = param_idx else { continue };
            let Some(val_str) = format_boundary_java(&b.value, &param_types[param_idx].param_type) else { continue };
            let args = param_types.iter().enumerate().map(|(i, p)| {
                if i == param_idx { val_str.clone() } else { bva_value_java(&p.param_type, BvaVariant::Valid).to_string() }
            }).collect::<Vec<_>>().join(", ");
            let safe_param: String = b.param_name.chars().map(|c| if c.is_ascii_alphanumeric() { c } else { '_' }).collect();
            match b.expected_behavior {
                ExpectedBehavior::ShouldSucceed => {
                    out.push_str(&format!("    @Test\n    @DisplayName(\"{fn_name} {safe_param} b{idx} succeeds\")\n"));
                    out.push_str(&format!("    void test{cap}{safe_param}B{idx}Succeeds() {{\n"));
                    out.push_str(&format!("        assertDoesNotThrow(() -> {fn_name}({args}));\n"));
                    out.push_str("    }\n\n");
                }
                ExpectedBehavior::ShouldFail => {
                    out.push_str(&format!("    @Test\n    @DisplayName(\"{fn_name} {safe_param} b{idx} fails\")\n"));
                    out.push_str(&format!("    void test{cap}{safe_param}B{idx}Fails() {{\n"));
                    out.push_str(&format!("        assertThrows(Exception.class, () -> {fn_name}({args}));\n"));
                    out.push_str("    }\n\n");
                }
                _ => {}
            }
        }
    } else {
        if has_error {
            out.push_str(&format!("    @Test\n    @DisplayName(\"{fn_name} throws on null input\")\n"));
            out.push_str(&format!("    void test{cap}RejectsNull() {{\n"));
            out.push_str(&format!("        assertThrows(Exception.class, () -> {fn_name}({}),\n", bva_values_java(param_count, param_types, BvaVariant::Null)));
            out.push_str("            \"null input must throw\");\n");
            out.push_str("    }\n\n");
        }

        out.push_str(&format!("    @Test\n    @DisplayName(\"{fn_name} handles empty/zero boundary\")\n"));
        out.push_str(&format!("    void test{cap}BoundaryEmpty() {{\n"));
        out.push_str(&format!("        assertDoesNotThrow(() -> {fn_name}({}),\n", bva_values_java(param_count, param_types, BvaVariant::Zero)));
        out.push_str("            \"empty/zero boundary must not throw\");\n");
        out.push_str("    }\n\n");

        out.push_str(&format!("    @Test\n    @DisplayName(\"{fn_name} handles large boundary values\")\n"));
        out.push_str(&format!("    void test{cap}BoundaryMax() {{\n"));
        out.push_str(&format!("        assertDoesNotThrow(() -> {fn_name}({}),\n", bva_values_java(param_count, param_types, BvaVariant::Max)));
        out.push_str("            \"large boundary must not throw\");\n");
        out.push_str("    }\n");
    }
    out.push_str("}\n");
    out
}

/// Generate Playwright E2E tests for a UI component.
fn generate_component_tests(surface: &TestableSurface, _lang: Language, base_url: &str) -> Option<Vec<GeneratedTest>> {
    let SurfaceMetadata::Component { props, has_forms, has_navigation, interactive_count, framework: _ } = &surface.metadata else {
        return None;
    };

    let comp = UiComponent {
        name: surface.name.clone(),
        file_path: surface.file_path.clone(),
        props: props.iter().map(|p| uitestgen::ComponentProp {
            name: p.clone(),
            prop_type: "any".into(),
            required: true,
        }).collect(),
        interactive_elements: vec![],
        forms: if *has_forms { vec![FormInfo { action: None, method: None, inputs: vec![] }] } else { vec![] },
        has_navigation: *has_navigation,
    };

    let content = uitestgen::generate_ui_tests(&[comp], base_url);
    if content.is_empty() {
        return None;
    }

    let test_count = content.matches("test('").count() + content.matches("test(\"").count();
    let base = surface.file_path.rsplit_once('.').map(|(b, _)| b).unwrap_or(&surface.file_path);
    Some(vec![GeneratedTest {
        file_path: format!("{}.e2e.ts", base),
        content,
        lang: Language::TypeScript,
        test_count: test_count.max(1),
        covers_crashes: false,
    }])
}

/// Generate API tests for a route surface.
fn generate_route_tests(surface: &TestableSurface, lang: Language) -> Option<Vec<GeneratedTest>> {
    let SurfaceMetadata::Route { method, path, param_count, has_body, has_auth_check, branch_count } = &surface.metadata else {
        return None;
    };

    let http_method = match method.as_str() {
        "POST" => HttpMethod::Post,
        "PUT" => HttpMethod::Put,
        "DELETE" => HttpMethod::Delete,
        "PATCH" => HttpMethod::Patch,
        _ => HttpMethod::Get,
    };

    let mut params = Vec::new();
    for segment in path.split('/') {
        if segment.starts_with(':') || (segment.starts_with('{') && segment.contains('}')) {
            let name = segment.trim_start_matches(':').trim_start_matches('{').trim_end_matches('}');
            params.push(ApiParam {
                name: name.to_string(),
                location: ParamLocation::Path,
                param_type: "string".into(),
                required: true,
            });
        }
    }

    if *has_body {
        params.push(ApiParam {
            name: "body".into(),
            location: ParamLocation::Body,
            param_type: "object".into(),
            required: true,
        });
    }

    let route = ApiRoute {
        method: http_method,
        path: path.clone(),
        handler_name: surface.name.clone(),
        params,
        file_path: surface.file_path.clone(),
        line: surface.line,
        branch_conditions: vec![],
    };

    let content = apitestgen::generate_api_tests(&[route], lang);
    if content.is_empty() {
        return None;
    }

    let test_count = content.matches("def test_").count()
        + content.matches("it('").count()
        + content.matches("it(\"").count();

    let base = surface.file_path.rsplit_once('.').map(|(b, _)| b).unwrap_or(&surface.file_path);
    let ext = match lang {
        Language::Python => "py",
        _ => "ts",
    };
    Some(vec![GeneratedTest {
        file_path: format!("{}_api_test.{}", base, ext),
        content,
        lang,
        test_count: test_count.max(1),
        covers_crashes: false,
    }])
}

/// Generate validation tests for config entries.
fn generate_config_tests(surface: &TestableSurface, lang: Language) -> Option<Vec<GeneratedTest>> {
    let SurfaceMetadata::Config { key, has_default, config_type } = &surface.metadata else {
        return None;
    };

    let base = surface.file_path.rsplit_once('.').map(|(b, _)| b).unwrap_or(&surface.file_path);

    let (content, ext) = match lang {
        Language::TypeScript | Language::Tsx => {
            let test = format!(
                "describe('config: {}', () => {{\n  it('should have {} defined', () => {{\n    expect(process.env.{}).toBeDefined();\n  }});\n\n  it('should not be empty', () => {{\n    expect(process.env.{}).not.toBe('');\n  }});\n}});\n",
                key, key, key, key
            );
            (test, "ts")
        }
        Language::Python => {
            let test = format!(
                "import os\nimport pytest\n\ndef test_{}_defined():\n    val = os.environ.get('{}')\n    assert val is not None, '{} must be set'\n\ndef test_{}_not_empty():\n    val = os.environ.get('{}', '')\n    assert len(val) > 0, '{} must not be empty'\n",
                key.to_lowercase(), key, key, key.to_lowercase(), key, key
            );
            (test, "py")
        }
        Language::Rust => {
            let test = format!(
                "#[cfg(test)]\nmod config_tests {{\n    #[test]\n    fn test_{}_env() {{\n        // Verify {} is set or has a sensible default\n        let val = std::env::var(\"{}\");\n        assert!(val.is_ok() || {}, \"{{}} must be set\", \"{}\");\n    }}\n}}\n",
                key.to_lowercase(), key, key, has_default, key
            );
            (test, "rs")
        }
        _ => return None,
    };

    Some(vec![GeneratedTest {
        file_path: format!("{}_config_test.{}", base, ext),
        content,
        lang,
        test_count: 2,
        covers_crashes: false,
    }])
}

/// Generate migration tests (schema validation).
fn generate_migration_tests(surface: &TestableSurface, lang: Language) -> Option<Vec<GeneratedTest>> {
    let base = surface.file_path.rsplit_once('.').map(|(b, _)| b).unwrap_or(&surface.file_path);
    let content = match lang {
        Language::TypeScript | Language::Tsx => {
            format!(
                "describe('migration: {}', () => {{\n  it('should apply without errors', async () => {{\n    // Run migration up\n    await expect(migrate.up()).resolves.not.toThrow();\n  }});\n\n  it('should rollback cleanly', async () => {{\n    await expect(migrate.down()).resolves.not.toThrow();\n  }});\n\n  it('should be idempotent', async () => {{\n    await migrate.up();\n    await expect(migrate.up()).resolves.not.toThrow();\n  }});\n}});\n",
                surface.name
            )
        }
        Language::Python => {
            format!(
                "import pytest\n\ndef test_{}_up():\n    # Run migration forward\n    migrate_up()\n\ndef test_{}_down():\n    # Run migration rollback\n    migrate_down()\n\ndef test_{}_idempotent():\n    migrate_up()\n    migrate_up()  # should not fail\n",
                surface.name, surface.name, surface.name
            )
        }
        _ => return None,
    };

    Some(vec![GeneratedTest {
        file_path: format!("{}_migration_test.{}", base, match lang { Language::Python => "py", _ => "ts" }),
        content,
        lang,
        test_count: 3,
        covers_crashes: false,
    }])
}

// ── BVA Variants ─────────────────────────────────────────────────────────────

#[derive(Clone, Copy)]
enum BvaVariant {
    Valid,
    Zero,
    Max,
    Negative,
    Invalid,
    None,
    Null,
    Undefined,
}

fn bva_value_rust(pt: &ParamType, variant: BvaVariant) -> &'static str {
    use ParamType::*;
    match (pt, variant) {
        (Integer { signed: false, bits: 8 }, BvaVariant::Valid) => "1",
        (Integer { signed: false, bits: 8 }, BvaVariant::Zero) => "0",
        (Integer { signed: false, bits: 8 }, BvaVariant::Max) => "255",
        (Integer { signed: false, bits: 8 }, BvaVariant::Invalid) => "256",
        (Integer { signed: false, bits: 64 }, BvaVariant::Valid) => "1u64",
        (Integer { signed: false, bits: 64 }, BvaVariant::Zero) => "0u64",
        (Integer { signed: false, bits: 64 }, BvaVariant::Max) => "u64::MAX",
        (Integer { signed: true, bits: 32 }, BvaVariant::Valid) => "1",
        (Integer { signed: true, bits: 32 }, BvaVariant::Zero) => "0",
        (Integer { signed: true, bits: 32 }, BvaVariant::Max) => "i32::MAX",
        (Integer { signed: true, bits: 32 }, BvaVariant::Negative) => "i32::MIN",
        (Integer { signed: true, bits: 64 }, BvaVariant::Valid) => "1i64",
        (Integer { signed: true, bits: 64 }, BvaVariant::Zero) => "0i64",
        (Integer { signed: true, bits: 64 }, BvaVariant::Max) => "i64::MAX",
        (Integer { signed: true, bits: 64 }, BvaVariant::Negative) => "i64::MIN",
        (Float { .. }, BvaVariant::Valid) => "1.0",
        (Float { .. }, BvaVariant::Zero) => "0.0",
        (Float { .. }, BvaVariant::Max) => "f64::MAX",
        (Float { .. }, BvaVariant::Negative) => "-f64::INFINITY",
        (String, BvaVariant::Valid) => "\"test_input\"",
        (String, BvaVariant::Zero) => "\"\"",
        (String, BvaVariant::Max) => "\"a\".repeat(10000).as_str()",
        (String, BvaVariant::Negative) => "\"\\0\"",
        (String, BvaVariant::Invalid) => "\"\"",
        (Bool, BvaVariant::Valid) => "true",
        (Bool, BvaVariant::Zero) => "false",
        (Bool, BvaVariant::Max) => "true",
        (Bool, BvaVariant::Negative) => "false",
        (Bool, BvaVariant::Invalid) => "false",
        (Array { .. }, BvaVariant::Valid) => "&[1u8]",
        (Array { .. }, BvaVariant::Zero) => "&[]",
        (Array { .. }, BvaVariant::Max) => "&[0u8; 10000]",
        (Option { .. }, BvaVariant::Valid) => "Some(1)",
        (Option { .. }, BvaVariant::Zero) => "None",
        (Option { .. }, BvaVariant::Invalid) => "None",
        _ => "42",
    }
}

fn bva_value_python(pt: &ParamType, variant: BvaVariant) -> &'static str {
    use ParamType::*;
    match (pt, variant) {
        (Integer { signed: true, bits: 32 }, BvaVariant::Valid) => "1",
        (Integer { signed: true, bits: 32 }, BvaVariant::Zero) => "0",
        (Integer { signed: true, bits: 32 }, BvaVariant::Max) => "2147483647",
        (Integer { signed: true, bits: 32 }, BvaVariant::Negative) => "-2147483648",
        (Integer { signed: true, bits: 64 }, BvaVariant::Valid) => "1",
        (Integer { signed: true, bits: 64 }, BvaVariant::Zero) => "0",
        (Integer { signed: true, bits: 64 }, BvaVariant::Max) => "10**18",
        (Float { .. }, BvaVariant::Valid) => "1.0",
        (Float { .. }, BvaVariant::Zero) => "0.0",
        (Float { .. }, BvaVariant::Max) => "1e308",
        (String, BvaVariant::Valid) => "\"test\"",
        (String, BvaVariant::Zero) => "\"\"",
        (String, BvaVariant::Max) => "\"x\" * 10000",
        (String, BvaVariant::Negative) => "\"\\0\"",
        (String, BvaVariant::Invalid) => "\"\"",
        (Bool, BvaVariant::Valid) => "True",
        (Bool, BvaVariant::Zero) => "False",
        (Bool, BvaVariant::Max) => "True",
        (Bool, BvaVariant::Invalid) => "False",
        (Array { .. }, BvaVariant::Valid) => "[1, 2, 3]",
        (Array { .. }, BvaVariant::Zero) => "[]",
        (Array { .. }, BvaVariant::Max) => "list(range(10000))",
        (Option { .. }, BvaVariant::Valid) => "1",
        (Option { .. }, BvaVariant::Zero) => "None",
        (Option { .. }, BvaVariant::None) => "None",
        (Option { .. }, BvaVariant::Invalid) => "None",
        _ => "42",
    }
}

fn bva_value_ts(pt: &ParamType, variant: BvaVariant) -> &'static str {
    use ParamType::*;
    match (pt, variant) {
        (Integer { signed: true, bits: 32 }, BvaVariant::Valid) => "1",
        (Integer { signed: true, bits: 32 }, BvaVariant::Zero) => "0",
        (Integer { signed: true, bits: 32 }, BvaVariant::Max) => "2147483647",
        (Integer { signed: true, bits: 32 }, BvaVariant::Negative) => "-2147483648",
        (Float { .. }, BvaVariant::Valid) => "1",
        (Float { .. }, BvaVariant::Zero) => "0",
        (Float { .. }, BvaVariant::Max) => "Number.MAX_SAFE_INTEGER",
        (Float { .. }, BvaVariant::Negative) => "-Infinity",
        (String, BvaVariant::Valid) => "'test'",
        (String, BvaVariant::Zero) => "''",
        (String, BvaVariant::Max) => "'x'.repeat(10000)",
        (String, BvaVariant::Negative) => "'\\0'",
        (String, BvaVariant::Invalid) => "''",
        (Bool, BvaVariant::Valid) => "true",
        (Bool, BvaVariant::Zero) => "false",
        (Bool, BvaVariant::Max) => "true",
        (Bool, BvaVariant::Invalid) => "false",
        (Array { .. }, BvaVariant::Valid) => "[1, 2, 3]",
        (Array { .. }, BvaVariant::Zero) => "[]",
        (Array { .. }, BvaVariant::Max) => "Array(10000).fill(0)",
        (Option { .. }, BvaVariant::Valid) => "1",
        (Option { .. }, BvaVariant::Zero) => "undefined",
        (Option { .. }, BvaVariant::None) => "undefined",
        (Option { .. }, BvaVariant::Null) => "null as any",
        (Option { .. }, BvaVariant::Undefined) => "undefined as any",
        _ => "42",
    }
}

fn bva_value_go(pt: &ParamType, variant: BvaVariant) -> &'static str {
    use ParamType::*;
    match (pt, variant) {
        (Integer { signed: false, bits: 64 }, BvaVariant::Valid) => "1",
        (Integer { signed: false, bits: 64 }, BvaVariant::Zero) => "0",
        (Integer { signed: false, bits: 64 }, BvaVariant::Max) => "math.MaxUint64",
        (Integer { signed: true, bits: 64 }, BvaVariant::Valid) => "1",
        (Integer { signed: true, bits: 64 }, BvaVariant::Zero) => "0",
        (Integer { signed: true, bits: 64 }, BvaVariant::Max) => "math.MaxInt64",
        (Integer { signed: true, bits: 64 }, BvaVariant::Negative) => "math.MinInt64",
        (Integer { signed: true, bits: 64 }, BvaVariant::Invalid) => "-1",
        (String, BvaVariant::Valid) => "\"test\"",
        (String, BvaVariant::Zero) => "\"\"",
        (String, BvaVariant::Max) => "strings.Repeat(\"x\", 10000)",
        (String, BvaVariant::Invalid) => "\"\"",
        (Bool, BvaVariant::Valid) => "true",
        (Bool, BvaVariant::Zero) => "false",
        (Bool, BvaVariant::Max) => "true",
        (Bool, BvaVariant::Invalid) => "false",
        _ => "42",
    }
}

fn bva_value_java(pt: &ParamType, variant: BvaVariant) -> &'static str {
    use ParamType::*;
    match (pt, variant) {
        (Integer { signed: true, bits: 32 }, BvaVariant::Valid) => "1",
        (Integer { signed: true, bits: 32 }, BvaVariant::Zero) => "0",
        (Integer { signed: true, bits: 32 }, BvaVariant::Max) => "Integer.MAX_VALUE",
        (Integer { signed: true, bits: 32 }, BvaVariant::Negative) => "Integer.MIN_VALUE",
        (Integer { signed: true, bits: 64 }, BvaVariant::Valid) => "1L",
        (Integer { signed: true, bits: 64 }, BvaVariant::Zero) => "0L",
        (Integer { signed: true, bits: 64 }, BvaVariant::Max) => "Long.MAX_VALUE",
        (Bool, BvaVariant::Valid) => "true",
        (Bool, BvaVariant::Zero) => "false",
        (Bool, BvaVariant::Max) => "true",
        (String, BvaVariant::Valid) => "\"test\"",
        (String, BvaVariant::Zero) => "\"\"",
        (String, BvaVariant::Max) => "\"x\".repeat(10000)",
        (String, BvaVariant::Invalid) => "\"\"",
        (Option { .. }, BvaVariant::Valid) => "1",
        (Option { .. }, BvaVariant::Zero) => "null",
        (Option { .. }, BvaVariant::Null) => "null",
        _ => "42",
    }
}

fn bva_values_rust(n: u16, params: &[ParamInfo], variant: BvaVariant) -> String {
    if params.is_empty() {
        return match variant {
            BvaVariant::Valid => bva_valid_rust(n),
            BvaVariant::Zero => bva_zero_rust(n),
            BvaVariant::Max => bva_max_rust(n),
            BvaVariant::Negative => bva_negative_rust(n),
            BvaVariant::Invalid => bva_invalid_rust(n),
            _ => bva_zero_rust(n),
        };
    }
    params
        .iter()
        .map(|p| bva_value_rust(&p.param_type, variant).to_string())
        .collect::<Vec<_>>()
        .join(", ")
}

fn bva_values_python(n: u16, params: &[ParamInfo], variant: BvaVariant) -> String {
    if params.is_empty() {
        return match variant {
            BvaVariant::Valid => bva_valid_python(n),
            BvaVariant::Zero => bva_zero_python(n),
            BvaVariant::Max => bva_max_python(n),
            BvaVariant::None => bva_none_python(n),
            _ => bva_zero_python(n),
        };
    }
    params
        .iter()
        .map(|p| bva_value_python(&p.param_type, variant).to_string())
        .collect::<Vec<_>>()
        .join(", ")
}

fn bva_values_ts(n: u16, params: &[ParamInfo], variant: BvaVariant) -> String {
    if params.is_empty() {
        return match variant {
            BvaVariant::Valid => bva_valid_ts(n),
            BvaVariant::Zero => bva_zero_ts(n),
            BvaVariant::Max => bva_max_ts(n),
            BvaVariant::Negative => bva_negative_ts(n),
            BvaVariant::Null => bva_null_ts(n),
            BvaVariant::Undefined => bva_undefined_ts(n),
            _ => bva_zero_ts(n),
        };
    }
    params
        .iter()
        .map(|p| bva_value_ts(&p.param_type, variant).to_string())
        .collect::<Vec<_>>()
        .join(", ")
}

fn bva_values_go(n: u16, params: &[ParamInfo], variant: BvaVariant) -> String {
    if params.is_empty() {
        return match variant {
            BvaVariant::Valid => bva_valid_go(n),
            BvaVariant::Zero => bva_zero_go(n),
            BvaVariant::Max => bva_max_go(n),
            BvaVariant::Invalid => bva_invalid_go(n),
            _ => bva_zero_go(n),
        };
    }
    params
        .iter()
        .map(|p| bva_value_go(&p.param_type, variant).to_string())
        .collect::<Vec<_>>()
        .join(", ")
}

fn bva_values_java(n: u16, params: &[ParamInfo], variant: BvaVariant) -> String {
    if params.is_empty() {
        return match variant {
            BvaVariant::Valid => bva_valid_java(n),
            BvaVariant::Zero => bva_zero_java(n),
            BvaVariant::Max => bva_max_java(n),
            BvaVariant::Null => bva_null_java(n),
            _ => bva_zero_java(n),
        };
    }
    params
        .iter()
        .map(|p| bva_value_java(&p.param_type, variant).to_string())
        .collect::<Vec<_>>()
        .join(", ")
}

// ── Helpers ──────────────────────────────────────────────────────────────────

fn capitalize(s: &str) -> String {
    let mut c = s.chars();
    match c.next() {
        None => String::new(),
        Some(f) => f.to_uppercase().collect::<String>() + c.as_str(),
    }
}

// ── Boundary Value Analysis: Rust (fallback when param_types empty) ───────────
fn bva_valid_rust(n: u16) -> String {
    (0..n).enumerate().map(|(i, _)| match i % 4 { 0 => "42", 1 => "\"test_input\"", 2 => "true", _ => "1.5" }).collect::<Vec<_>>().join(", ")
}
fn bva_zero_rust(n: u16) -> String {
    (0..n).enumerate().map(|(i, _)| match i % 4 { 0 => "0", 1 => "\"\"", 2 => "false", _ => "0.0" }).collect::<Vec<_>>().join(", ")
}
fn bva_max_rust(n: u16) -> String {
    (0..n).enumerate().map(|(i, _)| match i % 4 { 0 => "i64::MAX", 1 => "\"a\".repeat(10000).as_str()", 2 => "true", _ => "f64::MAX" }).collect::<Vec<_>>().join(", ")
}
fn bva_negative_rust(n: u16) -> String {
    (0..n).enumerate().map(|(i, _)| match i % 4 { 0 => "-1", 1 => "\"\\0\"", 2 => "false", _ => "-f64::INFINITY" }).collect::<Vec<_>>().join(", ")
}
fn bva_invalid_rust(n: u16) -> String {
    if n == 0 { String::new() } else { (0..n).enumerate().map(|(i, _)| match i % 3 { 0 => "\"\"", 1 => "0", _ => "false" }).collect::<Vec<_>>().join(", ") }
}

// ── Boundary Value Analysis: Python ───────────────────────────────────────
fn bva_valid_python(n: u16) -> String {
    (0..n).enumerate().map(|(i, _)| match i % 4 { 0 => "42", 1 => "\"test\"", 2 => "True", _ => "[1, 2, 3]" }).collect::<Vec<_>>().join(", ")
}
fn bva_zero_python(n: u16) -> String {
    (0..n).enumerate().map(|(i, _)| match i % 4 { 0 => "0", 1 => "\"\"", 2 => "False", _ => "[]" }).collect::<Vec<_>>().join(", ")
}
fn bva_max_python(n: u16) -> String {
    (0..n).enumerate().map(|(i, _)| match i % 4 { 0 => "10**18", 1 => "\"x\" * 10000", 2 => "True", _ => "list(range(10000))" }).collect::<Vec<_>>().join(", ")
}
fn bva_none_python(n: u16) -> String {
    (0..n).map(|_| "None").collect::<Vec<_>>().join(", ")
}

// ── Boundary Value Analysis: TypeScript ───────────────────────────────────
fn bva_valid_ts(n: u16) -> String {
    (0..n).enumerate().map(|(i, _)| match i % 4 { 0 => "42", 1 => "'test'", 2 => "true", _ => "[1, 2, 3]" }).collect::<Vec<_>>().join(", ")
}
fn bva_zero_ts(n: u16) -> String {
    (0..n).enumerate().map(|(i, _)| match i % 4 { 0 => "0", 1 => "''", 2 => "false", _ => "[]" }).collect::<Vec<_>>().join(", ")
}
fn bva_max_ts(n: u16) -> String {
    (0..n).enumerate().map(|(i, _)| match i % 4 { 0 => "Number.MAX_SAFE_INTEGER", 1 => "'x'.repeat(10000)", 2 => "true", _ => "Array(10000).fill(0)" }).collect::<Vec<_>>().join(", ")
}
fn bva_negative_ts(n: u16) -> String {
    (0..n).enumerate().map(|(i, _)| match i % 4 { 0 => "-1", 1 => "'\\0'", 2 => "false", _ => "[-Infinity]" }).collect::<Vec<_>>().join(", ")
}
fn bva_null_ts(n: u16) -> String {
    (0..n).map(|_| "null as any").collect::<Vec<_>>().join(", ")
}
fn bva_undefined_ts(n: u16) -> String {
    (0..n).map(|_| "undefined as any").collect::<Vec<_>>().join(", ")
}

// ── Boundary Value Analysis: Go ───────────────────────────────────────────
fn bva_valid_go(n: u16) -> String {
    (0..n).enumerate().map(|(i, _)| match i % 3 { 0 => "42", 1 => "\"test\"", _ => "true" }).collect::<Vec<_>>().join(", ")
}
fn bva_zero_go(n: u16) -> String {
    (0..n).enumerate().map(|(i, _)| match i % 3 { 0 => "0", 1 => "\"\"", _ => "false" }).collect::<Vec<_>>().join(", ")
}
fn bva_max_go(n: u16) -> String {
    (0..n).enumerate().map(|(i, _)| match i % 3 { 0 => "math.MaxInt64", 1 => "strings.Repeat(\"x\", 10000)", _ => "true" }).collect::<Vec<_>>().join(", ")
}
fn bva_invalid_go(n: u16) -> String {
    (0..n).enumerate().map(|(i, _)| match i % 3 { 0 => "-1", 1 => "\"\"", _ => "false" }).collect::<Vec<_>>().join(", ")
}

// ── Boundary Value Analysis: Java ─────────────────────────────────────────
fn bva_valid_java(n: u16) -> String {
    (0..n).enumerate().map(|(i, _)| match i % 3 { 0 => "42", 1 => "\"test\"", _ => "true" }).collect::<Vec<_>>().join(", ")
}
fn bva_zero_java(n: u16) -> String {
    (0..n).enumerate().map(|(i, _)| match i % 3 { 0 => "0", 1 => "\"\"", _ => "false" }).collect::<Vec<_>>().join(", ")
}
fn bva_max_java(n: u16) -> String {
    (0..n).enumerate().map(|(i, _)| match i % 3 { 0 => "Integer.MAX_VALUE", 1 => "\"x\".repeat(10000)", _ => "true" }).collect::<Vec<_>>().join(", ")
}
fn bva_null_java(n: u16) -> String {
    (0..n).map(|_| "null").collect::<Vec<_>>().join(", ")
}

// ── Scenario generation (IR path) ─────────────────────────────────────────────

fn boundary_value_to_scenario_value(bv: &BoundaryValue) -> ScenarioValue {
    match bv {
        BoundaryValue::Integer(i) => ScenarioValue::Int(*i),
        BoundaryValue::Float(f) => ScenarioValue::Float(*f),
        BoundaryValue::String(s) => ScenarioValue::String(s.clone()),
        BoundaryValue::Bool(b) => ScenarioValue::Bool(*b),
        BoundaryValue::Null => ScenarioValue::Null,
        BoundaryValue::Empty => ScenarioValue::String(String::new()),
    }
}

fn valid_scenario_value_for_param(pt: &ParamType) -> ScenarioValue {
    use ParamType::*;
    match pt {
        Integer { .. } => ScenarioValue::Int(1),
        Float { .. } => ScenarioValue::Float(1.0),
        String => ScenarioValue::String("valid".to_string()),
        Bool => ScenarioValue::Bool(true),
        _ => ScenarioValue::Int(1),
    }
}

fn build_args_for_boundary(
    param_types: &[ParamInfo],
    boundary: &DerivedBoundary,
) -> Vec<ScenarioValue> {
    param_types
        .iter()
        .map(|p| {
            if p.name == boundary.param_name {
                boundary_value_to_scenario_value(&boundary.value)
            } else {
                valid_scenario_value_for_param(&p.param_type)
            }
        })
        .collect()
}

fn build_valid_args(param_types: &[ParamInfo]) -> Vec<ScenarioValue> {
    param_types
        .iter()
        .map(|p| valid_scenario_value_for_param(&p.param_type))
        .collect()
}

fn build_invalid_args(param_types: &[ParamInfo]) -> Vec<ScenarioValue> {
    param_types
        .iter()
        .map(|p| match &p.param_type {
            ParamType::Integer { .. } => ScenarioValue::Int(-999999),
            ParamType::String => ScenarioValue::String(String::new()),
            ParamType::Bool => ScenarioValue::Null,
            _ => ScenarioValue::Null,
        })
        .collect()
}

/// Generate test scenarios (IR) for a surface. This is the new path that produces
/// structured scenarios instead of raw code strings. The scenarios can then be
/// compiled to any language by the interpreter.
pub fn generate_scenarios_for_surface(
    surface: &TestableSurface,
) -> Vec<crate::scenario::TestScenario> {
    match surface.kind {
        SurfaceKind::Function | SurfaceKind::Method => {
            generate_logic_scenarios(surface)
        }
        SurfaceKind::Route => generate_route_scenarios(surface),
        SurfaceKind::Component => generate_component_scenarios(surface),
        SurfaceKind::ConfigEntry => generate_config_scenarios(surface),
        SurfaceKind::Migration => {
            // Migration: generate basic scenarios
            generate_migration_scenarios(surface)
        }
    }
}

fn generate_logic_scenarios(surface: &TestableSurface) -> Vec<crate::scenario::TestScenario> {
    let SurfaceMetadata::Logic {
        param_types,
        has_error_return,
        ..
    } = &surface.metadata
    else {
        return Vec::new();
    };

    let lang = match Language::from_path(Path::new(&surface.file_path)) {
        Some(l) => l,
        None => return Vec::new(),
    };

    let target = Some(TargetInfo {
        kind: TargetKind::Function,
        name: surface.name.clone(),
        file_path: Some(surface.file_path.clone()),
        line: Some(surface.line),
    });

    let mut scenarios = Vec::new();

    for boundary in load_source_for_surface(surface)
        .map(|source| derive_bva_from_body(&source, lang))
        .unwrap_or_default()
    {
        let param_idx = param_types.iter().position(|p| p.name == boundary.param_name);
        let Some(param_idx) = param_idx else { continue };

        let test_type = match boundary.expected_behavior {
            ExpectedBehavior::ShouldSucceed => TestType::EdgeCase,
            ExpectedBehavior::ShouldFail => TestType::EdgeCase,
            _ => TestType::Unit,
        };

        let args = build_args_for_boundary(param_types, &boundary);
        let expectation = match boundary.expected_behavior {
            ExpectedBehavior::ShouldSucceed => {
                if *has_error_return {
                    Some(Expectation::ReturnsOk(None))
                } else {
                    Some(Expectation::DoesNotPanic)
                }
            }
            ExpectedBehavior::ShouldFail => {
                if *has_error_return {
                    Some(Expectation::ReturnsErr(None))
                } else {
                    Some(Expectation::Throws {
                        message: None,
                        type_name: None,
                    })
                }
            }
            _ => None,
        };

        let safe_param: String = boundary
            .param_name
            .chars()
            .map(|c| if c.is_ascii_alphanumeric() { c } else { '_' })
            .collect();
        scenarios.push(TestScenario {
            name: format!("{}_boundary_{}", surface.name, safe_param),
            test_type,
            target: target.clone(),
            steps: vec![ScenarioStep::FunctionCall {
                name: surface.name.clone(),
                args,
                expectation,
            }],
            meta: Some(ScenarioMeta {
                generator: Some("generate_scenarios_for_surface".to_string()),
                confidence: Some(0.8),
                tags: vec!["bva".to_string(), "boundary".to_string()],
            }),
        });
    }

    // Happy-path scenario
    scenarios.push(TestScenario {
        name: format!("{}_happy_path", surface.name),
        test_type: TestType::Unit,
        target: target.clone(),
        steps: vec![ScenarioStep::FunctionCall {
            name: surface.name.clone(),
            args: build_valid_args(param_types),
            expectation: Some(if *has_error_return {
                Expectation::ReturnsOk(None)
            } else {
                Expectation::DoesNotPanic
            }),
        }],
        meta: Some(ScenarioMeta {
            generator: Some("generate_scenarios_for_surface".to_string()),
            confidence: Some(0.9),
            tags: vec!["happy_path".to_string()],
        }),
    });

    // Error-path scenario if has_error_return
    if *has_error_return {
        scenarios.push(TestScenario {
            name: format!("{}_error_path", surface.name),
            test_type: TestType::Unit,
            target,
            steps: vec![ScenarioStep::FunctionCall {
                name: surface.name.clone(),
                args: build_invalid_args(param_types),
                expectation: Some(Expectation::ReturnsErr(None)),
            }],
            meta: Some(ScenarioMeta {
                generator: Some("generate_scenarios_for_surface".to_string()),
                confidence: Some(0.8),
                tags: vec!["error_path".to_string()],
            }),
        });
    }

    scenarios
}

fn generate_route_scenarios(surface: &TestableSurface) -> Vec<crate::scenario::TestScenario> {
    let SurfaceMetadata::Route {
        method,
        path,
        has_body,
        has_auth_check,
        ..
    } = &surface.metadata
    else {
        return Vec::new();
    };

    let target = Some(TargetInfo {
        kind: TargetKind::Route,
        name: surface.name.clone(),
        file_path: Some(surface.file_path.clone()),
        line: Some(surface.line),
    });

    let base_url = "http://localhost:3000";
    let url = format!("{}{}", base_url, path);

    let mut scenarios = Vec::new();

    // Valid request (200)
    scenarios.push(TestScenario {
        name: format!("{}_valid_request", surface.name),
        test_type: TestType::API,
        target: target.clone(),
        steps: vec![ScenarioStep::HttpRequest {
            method: method.clone(),
            url: url.clone(),
            headers: None,
            body: if *has_body {
                Some(ScenarioValue::Object(std::collections::HashMap::new()))
            } else {
                None
            },
            expectation: Some(HttpExpectation {
                status_code: Some(200),
                headers: None,
                body_matches: None,
            }),
        }],
        meta: Some(ScenarioMeta {
            generator: Some("generate_scenarios_for_surface".to_string()),
            confidence: Some(0.9),
            tags: vec!["valid".to_string()],
        }),
    });

    // Missing params (400)
    let mut missing_url = url.clone();
    for segment in path.split('/') {
        if segment.starts_with(':') || (segment.starts_with('{') && segment.contains('}')) {
            let param_name = segment
                .trim_start_matches(':')
                .trim_start_matches('{')
                .trim_end_matches('}');
            missing_url = missing_url.replace(&format!(":{}", param_name), "");
            missing_url = missing_url.replace(&format!("{{{}}}", param_name), "");
        }
    }
    scenarios.push(TestScenario {
        name: format!("{}_missing_params", surface.name),
        test_type: TestType::API,
        target: target.clone(),
        steps: vec![ScenarioStep::HttpRequest {
            method: method.clone(),
            url: missing_url,
            headers: None,
            body: None,
            expectation: Some(HttpExpectation {
                status_code: Some(400),
                headers: None,
                body_matches: None,
            }),
        }],
        meta: Some(ScenarioMeta {
            generator: Some("generate_scenarios_for_surface".to_string()),
            confidence: Some(0.7),
            tags: vec!["missing_params".to_string()],
        }),
    });

    // Auth (401/403) if has_auth_check
    if *has_auth_check {
        scenarios.push(TestScenario {
            name: format!("{}_unauthorized", surface.name),
            test_type: TestType::API,
            target,
            steps: vec![ScenarioStep::HttpRequest {
                method: method.clone(),
                url,
                headers: None,
                body: None,
                expectation: Some(HttpExpectation {
                    status_code: Some(401),
                    headers: None,
                    body_matches: None,
                }),
            }],
            meta: Some(ScenarioMeta {
                generator: Some("generate_scenarios_for_surface".to_string()),
                confidence: Some(0.8),
                tags: vec!["auth".to_string(), "unauthorized".to_string()],
            }),
        });
    }

    scenarios
}

fn generate_component_scenarios(surface: &TestableSurface) -> Vec<crate::scenario::TestScenario> {
    let SurfaceMetadata::Component {
        has_navigation,
        ..
    } = &surface.metadata
    else {
        return Vec::new();
    };

    let target = Some(TargetInfo {
        kind: TargetKind::Component,
        name: surface.name.clone(),
        file_path: Some(surface.file_path.clone()),
        line: Some(surface.line),
    });

    let base_url = "http://localhost:3000";
    let url = format!("{}/#/{}", base_url, surface.name.to_lowercase().replace(' ', "-"));

    let mut steps = vec![ScenarioStep::Browser(BrowserAction::Navigate {
        url: url.clone(),
    })];

    if *has_navigation {
        steps.push(ScenarioStep::Browser(BrowserAction::Click {
            selector: format!("[data-testid=\"{}\"]", surface.name),
        }));
    }

    vec![TestScenario {
        name: format!("{}_renders", surface.name),
        test_type: TestType::UI,
        target,
        steps,
        meta: Some(ScenarioMeta {
            generator: Some("generate_scenarios_for_surface".to_string()),
            confidence: Some(0.8),
            tags: vec!["ui".to_string(), "component".to_string()],
        }),
    }]
}

fn generate_config_scenarios(surface: &TestableSurface) -> Vec<crate::scenario::TestScenario> {
    let SurfaceMetadata::Config { key, has_default, config_type } = &surface.metadata else {
        return Vec::new();
    };

    let target = Some(TargetInfo {
        kind: TargetKind::Function,
        name: surface.name.clone(),
        file_path: Some(surface.file_path.clone()),
        line: Some(surface.line),
    });

    vec![TestScenario {
        name: format!("config_{}_defined", key),
        test_type: TestType::Config,
        target,
        steps: vec![ScenarioStep::Assert {
            expression: format!("config.{}", key),
            expectation: Expectation::DoesNotPanic,
        }],
        meta: Some(ScenarioMeta {
            generator: Some("generate_scenarios_for_surface".to_string()),
            confidence: Some(0.8),
            tags: vec!["config".to_string(), "validation".to_string()],
        }),
    }]
}

fn generate_migration_scenarios(surface: &TestableSurface) -> Vec<crate::scenario::TestScenario> {
    let target = Some(TargetInfo {
        kind: TargetKind::Function,
        name: surface.name.clone(),
        file_path: Some(surface.file_path.clone()),
        line: Some(surface.line),
    });

    vec![TestScenario {
        name: format!("{}_apply", surface.name),
        test_type: TestType::Integration,
        target,
        steps: vec![ScenarioStep::Setup(SetupStep::DbSeed {
            table: "migrations".to_string(),
            data: ScenarioValue::String(surface.name.clone()),
        })],
        meta: Some(ScenarioMeta {
            generator: Some("generate_scenarios_for_surface".to_string()),
            confidence: Some(0.7),
            tags: vec!["migration".to_string()],
        }),
    }]
}

/// Generate test scenarios for coverage gaps. Filters to Untested, MissingApiTest,
/// and MissingE2E gap kinds only.
pub fn generate_scenarios_for_gaps(
    gaps: &[CoverageGap],
) -> Vec<crate::scenario::TestScenario> {
    gaps.iter()
        .filter(|g| {
            matches!(
                g.gap_kind,
                GapKind::Untested | GapKind::MissingApiTest | GapKind::MissingE2E
            )
        })
        .flat_map(|g| generate_scenarios_for_surface(&g.surface))
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::test_impact::*;

    fn make_fn_surface(name: &str) -> TestableSurface {
        use crate::signature_parser::{ParamInfo, ParamType};
        TestableSurface {
            hash: 1,
            name: name.into(),
            fqn: format!("test::{}", name),
            kind: SurfaceKind::Function,
            file_path: "src/auth.ts".into(),
            line: 1,
            metadata: SurfaceMetadata::Logic {
                param_count: 2,
                param_types: vec![
                    ParamInfo {
                        name: "token".into(),
                        param_type: ParamType::String,
                        optional: false,
                        has_default: false,
                    },
                    ParamInfo {
                        name: "ttl".into(),
                        param_type: ParamType::Integer { signed: true, bits: 32 },
                        optional: false,
                        has_default: false,
                    },
                ],
                has_error_return: true,
                complexity: 5,
                is_public: true,
            },
        }
    }

    fn make_route_surface() -> TestableSurface {
        TestableSurface {
            hash: 2,
            name: "get_users".into(),
            fqn: "api::get_users".into(),
            kind: SurfaceKind::Route,
            file_path: "src/api/users.py".into(),
            line: 1,
            metadata: SurfaceMetadata::Route {
                method: "GET".into(),
                path: "/api/users/:id".into(),
                param_count: 1,
                has_body: false,
                has_auth_check: true,
                branch_count: 2,
            },
        }
    }

    fn make_component_surface() -> TestableSurface {
        TestableSurface {
            hash: 3,
            name: "LoginForm".into(),
            fqn: "components::LoginForm".into(),
            kind: SurfaceKind::Component,
            file_path: "src/components/LoginForm.tsx".into(),
            line: 1,
            metadata: SurfaceMetadata::Component {
                props: vec!["email".into(), "onSubmit".into()],
                has_forms: true,
                has_navigation: false,
                interactive_count: 3,
                framework: "react".into(),
            },
        }
    }

    #[test]
    fn generate_logic_test_ts() {
        let surface = make_fn_surface("validateToken");
        let tests = generate_for_surface(&surface, None).unwrap();
        assert!(!tests.is_empty());
        assert!(tests[0].content.contains("validateToken"));
        assert!(tests[0].content.contains("throws on null"), "should test null rejection");
        assert!(tests[0].content.contains("invalid types"), "should test type confusion");
        assert!(tests[0].content.contains("boundary"), "should test boundaries");
    }

    #[test]
    fn generate_route_test_python() {
        let surface = make_route_surface();
        let tests = generate_for_surface(&surface, None).unwrap();
        assert!(!tests.is_empty());
        assert!(tests[0].content.contains("users"));
        assert!(tests[0].content.contains("test_get"));
    }

    #[test]
    fn generate_component_test() {
        let surface = make_component_surface();
        let tests = generate_for_surface(&surface, Some("http://localhost:3000")).unwrap();
        assert!(!tests.is_empty());
        assert!(tests[0].content.contains("LoginForm"));
        assert!(tests[0].file_path.contains("e2e"));
    }

    #[test]
    fn generate_scenarios_for_surface_returns_structured_scenarios() {
        let surface = make_fn_surface("validateToken");
        let scenarios = generate_scenarios_for_surface(&surface);
        assert!(!scenarios.is_empty(), "should produce at least happy-path and error-path");
        assert!(scenarios.iter().any(|s| s.name.contains("happy_path")));
        assert!(scenarios.iter().any(|s| s.name.contains("error_path")));
        assert!(scenarios.iter().all(|s| s.target.is_some()));
    }

    #[test]
    fn generate_scenarios_for_gaps_filters_and_produces_scenarios() {
        let gaps = vec![
            CoverageGap {
                surface: make_fn_surface("foo"),
                gap_kind: GapKind::Untested,
                severity: crate::test_impact::GapSeverity::High,
                description: "untested".into(),
                suggested_test_types: vec![crate::test_impact::TestType::Unit],
            },
        ];
        let scenarios = generate_scenarios_for_gaps(&gaps);
        assert!(!scenarios.is_empty());
    }

    #[test]
    fn orchestrate_gaps() {
        let gaps = vec![
            CoverageGap {
                surface: make_fn_surface("login"),
                gap_kind: GapKind::Untested,
                severity: GapSeverity::High,
                description: "untested".into(),
                suggested_test_types: vec![crate::test_impact::TestType::Unit],
            },
            CoverageGap {
                surface: make_route_surface(),
                gap_kind: GapKind::MissingApiTest,
                severity: GapSeverity::Critical,
                description: "no api test".into(),
                suggested_test_types: vec![crate::test_impact::TestType::Api],
            },
        ];
        let result = generate_tests_for_gaps(&gaps, None);
        assert_eq!(result.surfaces_covered, 2);
        assert!(result.test_count > 0);
    }
}
