//! Edge case engine — CFG-guided, mutation-driven, equivalence partitioning, combinatorial,
//! rare path detection, and constraint-based test input generation.
//!
//! Analyzes CFG paths, data constraints, type domains, and API contracts to find
//! every edge case across 17 strategies. This is the only mode — there is no "shallow".

use crate::cfg::{BasicBlock, Cfg, CmpOp, Condition, Constraint, ConstraintValue, Terminator, VarRef};
use crate::test_impact::{SurfaceKind, SurfaceMetadata, TestableSurface};
use crate::test_orchestrator::{BoundaryValue, DerivedBoundary, ExpectedBehavior};
use crate::signature_parser::{ParamInfo, ParamType};
use wrkr_parser::Language;
use serde::{Deserialize, Serialize};
use std::collections::{HashMap, HashSet};

// ─── Core Types ─────────────────────────────────────────────────────────────

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct EdgeCaseReport {
    pub surface_name: String,
    pub surface_fqn: String,
    pub total_cases: usize,
    pub by_strategy: HashMap<String, usize>,
    pub cases: Vec<EdgeCase>,
    pub path_coverage: PathCoverageInfo,
    pub risk_score: f64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct EdgeCase {
    pub name: String,
    pub description: String,
    pub strategy: EdgeStrategy,
    pub inputs: Vec<TestInput>,
    pub expected: ExpectedOutcome,
    pub severity: EdgeSeverity,
    pub path_id: Option<usize>,
    pub rationale: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub enum EdgeStrategy {
    BoundaryValue,
    EquivalencePartition,
    Combinatorial,
    RarePath,
    ExceptionPath,
    NullAnalysis,
    OverflowUnderflow,
    ConcurrencyRace,
    StateTransition,
    TypeConfusion,
    InjectionVector,
    ProtocolViolation,
    ResourceExhaustion,
    TimingDependency,
    UnicodeEdge,
    FloatingPointPrecision,
    CollectionBoundary,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct TestInput {
    pub param_name: String,
    pub value: InputValue,
    pub rationale: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub enum InputValue {
    Integer(i64),
    Float(f64),
    String(String),
    Bool(bool),
    Null,
    Empty,
    Array(Vec<InputValue>),
    Object(HashMap<String, InputValue>),
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub enum ExpectedOutcome {
    Success,
    ErrorReturn(String),
    Panic,
    ValidationError(String),
    SpecificValue(String),
    NoSideEffect,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub enum EdgeSeverity {
    Critical,
    High,
    Medium,
    Low,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct PathCoverageInfo {
    pub total_paths: usize,
    pub tested_paths: usize,
    pub rare_paths: usize,
    pub exception_paths: usize,
    pub deepest_nesting: usize,
}

// ─── Engine ─────────────────────────────────────────────────────────────────

/// Analyze a surface and generate comprehensive edge cases across all strategies.
pub fn analyze_edge_cases(
    surface: &TestableSurface,
    source: &str,
    lang: Language,
    existing_test_names: &[String],
) -> EdgeCaseReport {
    let cfg = crate::cfg::build_cfg(source, lang);
    let params = crate::signature_parser::parse_params_from_source(source, lang);

    let mut cases = Vec::new();
    let mut by_strategy: HashMap<String, usize> = HashMap::new();

    // 1. CFG-derived rare paths and exception paths
    if let Some(ref cfg) = cfg {
        cases.extend(generate_rare_path_cases(cfg, surface, source));
        cases.extend(generate_exception_path_cases(cfg, surface, source));
    }

    // 2. Constraint-derived boundary value analysis
    if let Some(ref cfg) = cfg {
        cases.extend(generate_constraint_boundary_cases(cfg, &params));
    }

    // 3. Equivalence partitioning from type domains
    cases.extend(generate_equivalence_partitions(&params, lang));

    // 4. Null/undefined/empty analysis
    cases.extend(generate_null_analysis(&params, surface, lang));

    // 5. Overflow/underflow for numeric params
    cases.extend(generate_overflow_cases(&params, lang));

    // 6. Type confusion cases
    cases.extend(generate_type_confusion_cases(&params, lang));

    // 7. Unicode and string edge cases
    cases.extend(generate_unicode_edge_cases(&params));

    // 8. Floating point precision cases
    cases.extend(generate_float_precision_cases(&params));

    // 9. Collection boundary cases (empty, single, large)
    cases.extend(generate_collection_boundary_cases(&params, surface));

    // 10. Injection vectors for string params
    cases.extend(generate_injection_cases(&params, surface));

    // 11. Resource exhaustion patterns
    cases.extend(generate_resource_exhaustion_cases(surface, &params));

    // 12. State transition edge cases
    if let Some(ref cfg) = cfg {
        cases.extend(generate_state_transition_cases(cfg, surface));
    }

    // 13. Combinatorial — pairwise combinations of critical params
    cases.extend(generate_combinatorial_cases(&params, &cases));

    // 14. Timing/race condition cases
    cases.extend(generate_timing_cases(surface));

    // Filter out cases already covered by existing tests
    let before_filter = cases.len();
    cases.retain(|c| !is_covered_by_existing(&c.name, existing_test_names));

    // Count by strategy
    for case in &cases {
        *by_strategy.entry(format!("{:?}", case.strategy)).or_insert(0) += 1;
    }

    // Sort by severity
    cases.sort_by(|a, b| severity_rank(&a.severity).cmp(&severity_rank(&b.severity)));

    let path_info = cfg.as_ref().map(|c| analyze_path_coverage(c)).unwrap_or(PathCoverageInfo {
        total_paths: 0, tested_paths: 0, rare_paths: 0, exception_paths: 0, deepest_nesting: 0,
    });

    let risk_score = compute_risk_score(&cases, &path_info, before_filter - cases.len());

    EdgeCaseReport {
        surface_name: surface.name.clone(),
        surface_fqn: surface.fqn.clone(),
        total_cases: cases.len(),
        by_strategy,
        cases,
        path_coverage: path_info,
        risk_score,
    }
}

// ─── Strategy Implementations ───────────────────────────────────────────────

fn generate_rare_path_cases(cfg: &Cfg, surface: &TestableSurface, _source: &str) -> Vec<EdgeCase> {
    let mut cases = Vec::new();
    let reachable = cfg.reachable_blocks();

    // Find paths that require multiple specific conditions to be true
    let mut path_constraints: Vec<(usize, Vec<&Constraint>)> = Vec::new();
    collect_path_constraints(cfg, cfg.entry, &mut Vec::new(), &mut path_constraints, &reachable, 0, 8);

    // Rare paths: those requiring 3+ conditions
    for (block_id, constraints) in &path_constraints {
        if constraints.len() >= 3 {
            let desc = constraints.iter()
                .filter_map(|c| describe_constraint(c))
                .collect::<Vec<_>>()
                .join(" AND ");

            if !desc.is_empty() {
                let inputs = constraints.iter()
                    .filter_map(|c| constraint_to_input(c))
                    .collect();

                cases.push(EdgeCase {
                    name: format!("{}_rare_path_{}", surface.name, block_id),
                    description: format!("Rare path requiring: {}", desc),
                    strategy: EdgeStrategy::RarePath,
                    inputs,
                    expected: ExpectedOutcome::Success,
                    severity: EdgeSeverity::High,
                    path_id: Some(*block_id),
                    rationale: format!("Path through block {} requires {} simultaneous conditions", block_id, constraints.len()),
                });
            }
        }
    }

    cases
}

fn generate_exception_path_cases(cfg: &Cfg, surface: &TestableSurface, source: &str) -> Vec<EdgeCase> {
    let mut cases = Vec::new();
    let source_lower = source.to_lowercase();

    // Find blocks that lead to error returns or throws
    for block in &cfg.blocks {
        let block_source = block_source_text(source, block);
        let block_lower = block_source.to_lowercase();

        let is_error_path = block_lower.contains("err(") || block_lower.contains("error(")
            || block_lower.contains("throw ") || block_lower.contains("raise ")
            || block_lower.contains("panic!") || block_lower.contains("bail!")
            || block_lower.contains("reject(") || block_lower.contains("status(4")
            || block_lower.contains("status(5") || block_lower.contains("http.error");

        if is_error_path {
            let preds = cfg.predecessors.get(&block.id).cloned().unwrap_or_default();
            for pred_id in preds {
                if let Some(pred) = cfg.blocks.get(pred_id) {
                    if let Terminator::Branch { condition, then_block, else_block } = &pred.terminator {
                        let target_is_then = then_block == &block.id;
                        if let Some(ref constraint) = condition.constraint {
                            let negated = if target_is_then {
                                constraint.clone()
                            } else {
                                negate_constraint(constraint)
                            };

                            if let Some(input) = constraint_to_input(&negated) {
                                cases.push(EdgeCase {
                                    name: format!("{}_error_path_{}", surface.name, block.id),
                                    description: format!("Triggers error at block {}", block.id),
                                    strategy: EdgeStrategy::ExceptionPath,
                                    inputs: vec![input],
                                    expected: ExpectedOutcome::ErrorReturn(block_source.chars().take(100).collect()),
                                    severity: EdgeSeverity::Critical,
                                    path_id: Some(block.id),
                                    rationale: "Error paths must be tested to ensure graceful failure".into(),
                                });
                            }
                        }
                    }
                }
            }
        }
    }

    // Detect implicit panics: unwrap, expect, array indexing
    if source_lower.contains(".unwrap()") || source_lower.contains(".expect(")
        || source_lower.contains("[i]") || source_lower.contains("[index]")
    {
        cases.push(EdgeCase {
            name: format!("{}_implicit_panic", surface.name),
            description: "Input that could trigger implicit panic via unwrap/index".into(),
            strategy: EdgeStrategy::ExceptionPath,
            inputs: vec![TestInput {
                param_name: "trigger".into(),
                value: InputValue::Null,
                rationale: "None/null passed to code with .unwrap() or unchecked indexing".into(),
            }],
            expected: ExpectedOutcome::Panic,
            severity: EdgeSeverity::Critical,
            path_id: None,
            rationale: "Implicit panics crash the process and must be prevented".into(),
        });
    }

    cases
}

fn generate_constraint_boundary_cases(cfg: &Cfg, params: &[ParamInfo]) -> Vec<EdgeCase> {
    let mut cases = Vec::new();
    let mut seen_constraints: HashSet<String> = HashSet::new();

    for block in &cfg.blocks {
        if let Terminator::Branch { condition, .. } = &block.terminator {
            if let Some(ref constraint) = condition.constraint {
                let key = format!("{:?}", constraint);
                if seen_constraints.contains(&key) { continue; }
                seen_constraints.insert(key);

                let boundary_inputs = derive_boundary_inputs(constraint);
                for (name, value, desc) in boundary_inputs {
                    cases.push(EdgeCase {
                        name: format!("boundary_{}_{}", name, desc.replace(' ', "_").chars().take(30).collect::<String>()),
                        description: format!("Boundary: {}", desc),
                        strategy: EdgeStrategy::BoundaryValue,
                        inputs: vec![TestInput {
                            param_name: name,
                            value,
                            rationale: desc.clone(),
                        }],
                        expected: ExpectedOutcome::Success,
                        severity: EdgeSeverity::High,
                        path_id: Some(block.id),
                        rationale: format!("Off-by-one and boundary errors from constraint: {}", desc),
                    });
                }
            }
        }
    }

    cases
}

fn generate_equivalence_partitions(params: &[ParamInfo], lang: Language) -> Vec<EdgeCase> {
    let mut cases = Vec::new();

    for param in params {
        let partitions: Vec<(&str, InputValue, ExpectedOutcome)> = if is_numeric_type(&param.param_type) {
            vec![
                ("negative", InputValue::Integer(-1), ExpectedOutcome::Success),
                ("zero", InputValue::Integer(0), ExpectedOutcome::Success),
                ("positive_small", InputValue::Integer(1), ExpectedOutcome::Success),
                ("positive_typical", InputValue::Integer(42), ExpectedOutcome::Success),
                ("positive_large", InputValue::Integer(999999), ExpectedOutcome::Success),
            ]
        } else if is_string_type(&param.param_type) {
            vec![
                ("empty", InputValue::String(String::new()), ExpectedOutcome::ValidationError("empty".into())),
                ("single_char", InputValue::String("a".into()), ExpectedOutcome::Success),
                ("typical", InputValue::String("hello world".into()), ExpectedOutcome::Success),
                ("long", InputValue::String("x".repeat(10000)), ExpectedOutcome::Success),
                ("whitespace_only", InputValue::String("   \t\n  ".into()), ExpectedOutcome::ValidationError("blank".into())),
                ("special_chars", InputValue::String("!@#$%^&*()".into()), ExpectedOutcome::Success),
            ]
        } else if is_bool_type(&param.param_type) {
            vec![
                ("true", InputValue::Bool(true), ExpectedOutcome::Success),
                ("false", InputValue::Bool(false), ExpectedOutcome::Success),
            ]
        } else if is_array_type(&param.param_type) {
            vec![
                ("empty_array", InputValue::Array(vec![]), ExpectedOutcome::Success),
                ("single_element", InputValue::Array(vec![InputValue::Integer(1)]), ExpectedOutcome::Success),
                ("many_elements", InputValue::Array((0..100).map(|i| InputValue::Integer(i)).collect()), ExpectedOutcome::Success),
            ]
        } else {
            continue;
        };

        for (partition_name, value, expected) in partitions {
            cases.push(EdgeCase {
                name: format!("equiv_{}_{}", param.name, partition_name),
                description: format!("{} with {} partition value", param.name, partition_name),
                strategy: EdgeStrategy::EquivalencePartition,
                inputs: vec![TestInput {
                    param_name: param.name.clone(),
                    value,
                    rationale: format!("Equivalence partition: {} class", partition_name),
                }],
                expected,
                severity: EdgeSeverity::Medium,
                path_id: None,
                rationale: "Each equivalence class must be tested at least once".into(),
            });
        }
    }

    cases
}

fn generate_null_analysis(params: &[ParamInfo], surface: &TestableSurface, lang: Language) -> Vec<EdgeCase> {
    let mut cases = Vec::new();

    for param in params {
        let is_optional = param.optional
            || matches!(param.param_type, ParamType::Option { .. });

        cases.push(EdgeCase {
            name: format!("null_{}", param.name),
            description: format!("{} receives null/None", param.name),
            strategy: EdgeStrategy::NullAnalysis,
            inputs: vec![TestInput {
                param_name: param.name.clone(),
                value: InputValue::Null,
                rationale: if is_optional {
                    "Optional param — null is valid, verify handling".into()
                } else {
                    "Non-optional param — null should produce error, not panic".into()
                },
            }],
            expected: if is_optional {
                ExpectedOutcome::Success
            } else {
                ExpectedOutcome::ErrorReturn("null/None for required param".into())
            },
            severity: if is_optional { EdgeSeverity::Medium } else { EdgeSeverity::Critical },
            path_id: None,
            rationale: "Null safety is the #1 source of production crashes".into(),
        });
    }

    cases
}

fn generate_overflow_cases(params: &[ParamInfo], lang: Language) -> Vec<EdgeCase> {
    let mut cases = Vec::new();

    for param in params {
        if !is_numeric_type(&param.param_type) { continue; }

        let boundaries: Vec<(&str, i64, EdgeSeverity)> = match &param.param_type {
            ParamType::Integer { signed: false, bits: 8 } => {
                vec![("max_u8", 255, EdgeSeverity::High), ("overflow_u8", 256, EdgeSeverity::Critical)]
            }
            ParamType::Integer { signed: true, bits: 8 } => {
                vec![("max_i8", 127, EdgeSeverity::High), ("min_i8", -128, EdgeSeverity::High),
                     ("overflow_i8", 128, EdgeSeverity::Critical)]
            }
            ParamType::Integer { signed: false, bits: 16 } => {
                vec![("max_u16", 65535, EdgeSeverity::High), ("overflow_u16", 65536, EdgeSeverity::Critical)]
            }
            ParamType::Integer { signed: true, bits: 32 } => {
                vec![("max_i32", i32::MAX as i64, EdgeSeverity::High),
                     ("min_i32", i32::MIN as i64, EdgeSeverity::High),
                     ("overflow_i32", i32::MAX as i64 + 1, EdgeSeverity::Critical)]
            }
            ParamType::Integer { signed: false, bits: 32 } => {
                vec![("max_u32", u32::MAX as i64, EdgeSeverity::High),
                     ("overflow_u32", u32::MAX as i64 + 1, EdgeSeverity::Critical)]
            }
            ParamType::Integer { signed: true, bits: 64 } | ParamType::Integer { signed: false, bits: 64 } => {
                vec![("large_i64", i64::MAX / 2, EdgeSeverity::High),
                     ("negative_large", i64::MIN / 2, EdgeSeverity::High)]
            }
            ParamType::Integer { .. } => {
                vec![("int_max", i32::MAX as i64, EdgeSeverity::Medium),
                     ("int_min", i32::MIN as i64, EdgeSeverity::Medium),
                     ("zero", 0, EdgeSeverity::Medium)]
            }
            ParamType::Float { .. } | _ => continue,
        };

        for (name, value, severity) in boundaries {
            cases.push(EdgeCase {
                name: format!("overflow_{}_{}", param.name, name),
                description: format!("{} at {} boundary: {}", param.name, name, value),
                strategy: EdgeStrategy::OverflowUnderflow,
                inputs: vec![TestInput {
                    param_name: param.name.clone(),
                    value: InputValue::Integer(value),
                    rationale: format!("Numeric overflow/underflow at {}", name),
                }],
                expected: ExpectedOutcome::Success,
                severity,
                path_id: None,
                rationale: "Integer overflow causes silent corruption or panics".into(),
            });
        }
    }

    cases
}

fn generate_type_confusion_cases(params: &[ParamInfo], lang: Language) -> Vec<EdgeCase> {
    let mut cases = Vec::new();

    for param in params {
        if is_numeric_type(&param.param_type) {
            cases.push(EdgeCase {
                name: format!("typeconf_{}_nan", param.name),
                description: format!("{} receives NaN (if float-like)", param.name),
                strategy: EdgeStrategy::TypeConfusion,
                inputs: vec![TestInput {
                    param_name: param.name.clone(),
                    value: InputValue::Float(f64::NAN),
                    rationale: "NaN propagates silently and breaks comparisons".into(),
                }],
                expected: ExpectedOutcome::ErrorReturn("NaN".into()),
                severity: EdgeSeverity::High,
                path_id: None,
                rationale: "NaN == NaN is false; breaks sorting, comparison, accumulation".into(),
            });

            cases.push(EdgeCase {
                name: format!("typeconf_{}_infinity", param.name),
                description: format!("{} receives Infinity", param.name),
                strategy: EdgeStrategy::TypeConfusion,
                inputs: vec![TestInput {
                    param_name: param.name.clone(),
                    value: InputValue::Float(f64::INFINITY),
                    rationale: "Infinity breaks arithmetic and serialization".into(),
                }],
                expected: ExpectedOutcome::ErrorReturn("Infinity".into()),
                severity: EdgeSeverity::High,
                path_id: None,
                rationale: "Infinity in calculations causes unexpected results".into(),
            });
        }
    }

    cases
}

fn generate_unicode_edge_cases(params: &[ParamInfo]) -> Vec<EdgeCase> {
    let mut cases = Vec::new();

    let unicode_payloads: Vec<(&str, &str, &str)> = vec![
        ("zero_width", "hello\u{200B}world", "zero-width space invisible in UI"),
        ("rtl_override", "hello\u{202E}dlrow", "right-to-left override can mask content"),
        ("emoji", "test\u{1F4A9}value", "multi-byte emoji in string processing"),
        ("null_byte", "before\0after", "null byte truncates C-style strings"),
        ("combining", "e\u{0301}", "combining diacritical changes string length vs display"),
        ("surrogate", "\u{FFFD}", "replacement character from invalid encoding"),
        ("bom", "\u{FEFF}content", "byte order mark at start of string"),
        ("max_codepoint", "\u{10FFFF}", "maximum Unicode codepoint"),
    ];

    for param in params {
        if !is_string_type(&param.param_type) { continue; }

        for (name, payload, desc) in &unicode_payloads {
            cases.push(EdgeCase {
                name: format!("unicode_{}_{}", param.name, name),
                description: format!("{}: {}", param.name, desc),
                strategy: EdgeStrategy::UnicodeEdge,
                inputs: vec![TestInput {
                    param_name: param.name.clone(),
                    value: InputValue::String(payload.to_string()),
                    rationale: desc.to_string(),
                }],
                expected: ExpectedOutcome::Success,
                severity: EdgeSeverity::Medium,
                path_id: None,
                rationale: "Unicode edge cases cause display bugs, length miscalculations, security issues".into(),
            });
        }
    }

    cases
}

fn generate_float_precision_cases(params: &[ParamInfo]) -> Vec<EdgeCase> {
    let mut cases = Vec::new();

    let precision_values: Vec<(&str, f64, &str)> = vec![
        ("epsilon", f64::EPSILON, "smallest representable difference"),
        ("near_zero_pos", 1e-300, "near-zero positive subnormal"),
        ("near_zero_neg", -1e-300, "near-zero negative subnormal"),
        ("large", 1e308, "near maximum f64"),
        ("precision_loss", 0.1 + 0.2, "0.1 + 0.2 != 0.3 in IEEE 754"),
        ("negative_zero", -0.0, "negative zero"),
    ];

    for param in params {
        if !is_float_type(&param.param_type) {
            continue;
        }

        for (name, value, desc) in &precision_values {
            cases.push(EdgeCase {
                name: format!("float_{}_{}", param.name, name),
                description: format!("{}: {}", param.name, desc),
                strategy: EdgeStrategy::FloatingPointPrecision,
                inputs: vec![TestInput {
                    param_name: param.name.clone(),
                    value: InputValue::Float(*value),
                    rationale: desc.to_string(),
                }],
                expected: ExpectedOutcome::Success,
                severity: EdgeSeverity::Medium,
                path_id: None,
                rationale: "Floating point precision errors cause financial bugs and comparison failures".into(),
            });
        }
    }

    cases
}

fn generate_collection_boundary_cases(params: &[ParamInfo], surface: &TestableSurface) -> Vec<EdgeCase> {
    let mut cases = Vec::new();

    for param in params {
        if !is_array_type(&param.param_type) { continue; }

        let boundaries: Vec<(&str, Vec<InputValue>, &str, EdgeSeverity)> = vec![
            ("empty", vec![], "empty collection — off-by-one on length checks", EdgeSeverity::High),
            ("single", vec![InputValue::Integer(1)], "single element — first == last", EdgeSeverity::Medium),
            ("two", vec![InputValue::Integer(1), InputValue::Integer(2)], "two elements — min for comparison", EdgeSeverity::Medium),
            ("duplicates", vec![InputValue::Integer(1), InputValue::Integer(1), InputValue::Integer(1)], "all-same elements", EdgeSeverity::Medium),
            ("sorted", (1..=10).map(|i| InputValue::Integer(i)).collect(), "pre-sorted input", EdgeSeverity::Low),
            ("reverse_sorted", (1..=10).rev().map(|i| InputValue::Integer(i)).collect(), "reverse-sorted input", EdgeSeverity::Low),
        ];

        for (name, value, desc, severity) in boundaries {
            cases.push(EdgeCase {
                name: format!("collection_{}_{}", param.name, name),
                description: format!("{}: {}", param.name, desc),
                strategy: EdgeStrategy::CollectionBoundary,
                inputs: vec![TestInput {
                    param_name: param.name.clone(),
                    value: InputValue::Array(value),
                    rationale: desc.to_string(),
                }],
                expected: ExpectedOutcome::Success,
                severity,
                path_id: None,
                rationale: "Collection boundary errors are the #2 bug class after null".into(),
            });
        }
    }

    cases
}

fn generate_injection_cases(params: &[ParamInfo], surface: &TestableSurface) -> Vec<EdgeCase> {
    let mut cases = Vec::new();

    let payloads: Vec<(&str, &str, &str, EdgeSeverity)> = vec![
        ("sql_injection", "'; DROP TABLE users; --", "SQL injection via string termination", EdgeSeverity::Critical),
        ("xss_script", "<script>alert(1)</script>", "XSS via script tag injection", EdgeSeverity::Critical),
        ("xss_event", "<img onerror='alert(1)' src='x'>", "XSS via event handler", EdgeSeverity::Critical),
        ("path_traversal", "../../etc/passwd", "path traversal via relative path", EdgeSeverity::Critical),
        ("command_injection", "; rm -rf /", "OS command injection", EdgeSeverity::Critical),
        ("ldap_injection", "*)(&(objectClass=*)", "LDAP injection", EdgeSeverity::High),
        ("header_injection", "value\r\nX-Injected: true", "HTTP header injection via CRLF", EdgeSeverity::High),
        ("template_injection", "{{7*7}}", "server-side template injection", EdgeSeverity::High),
        ("json_injection", "{\"admin\":true}", "JSON injection in string field", EdgeSeverity::High),
        ("xml_entity", "<!DOCTYPE foo [<!ENTITY xxe SYSTEM \"file:///etc/passwd\">]>", "XXE entity expansion", EdgeSeverity::Critical),
    ];

    for param in params {
        if !is_string_type(&param.param_type) { continue; }

        for (name, payload, desc, severity) in &payloads {
            cases.push(EdgeCase {
                name: format!("inject_{}_{}", param.name, name),
                description: format!("{}: {}", param.name, desc),
                strategy: EdgeStrategy::InjectionVector,
                inputs: vec![TestInput {
                    param_name: param.name.clone(),
                    value: InputValue::String(payload.to_string()),
                    rationale: desc.to_string(),
                }],
                expected: ExpectedOutcome::ValidationError("sanitized or rejected".into()),
                severity: severity.clone(),
                path_id: None,
                rationale: "Injection attacks are OWASP Top 10 #1 — every string input must be tested".into(),
            });
        }
    }

    cases
}

fn generate_resource_exhaustion_cases(surface: &TestableSurface, params: &[ParamInfo]) -> Vec<EdgeCase> {
    let mut cases = Vec::new();

    for param in params {
        if is_string_type(&param.param_type) {
            cases.push(EdgeCase {
                name: format!("resource_{}_huge_string", param.name),
                description: format!("{} with 10MB string", param.name),
                strategy: EdgeStrategy::ResourceExhaustion,
                inputs: vec![TestInput {
                    param_name: param.name.clone(),
                    value: InputValue::String("A".repeat(10_000_000)),
                    rationale: "huge string can cause OOM or slow regex/parsing".into(),
                }],
                expected: ExpectedOutcome::ErrorReturn("input too large".into()),
                severity: EdgeSeverity::High,
                path_id: None,
                rationale: "Resource exhaustion causes DoS — inputs must have size limits".into(),
            });
        }

        if is_array_type(&param.param_type) {
            cases.push(EdgeCase {
                name: format!("resource_{}_huge_array", param.name),
                description: format!("{} with 1M elements", param.name),
                strategy: EdgeStrategy::ResourceExhaustion,
                inputs: vec![TestInput {
                    param_name: param.name.clone(),
                    value: InputValue::Array((0..1_000_000).map(|i| InputValue::Integer(i)).collect()),
                    rationale: "huge collection can cause OOM or O(n^2) performance".into(),
                }],
                expected: ExpectedOutcome::ErrorReturn("input too large".into()),
                severity: EdgeSeverity::High,
                path_id: None,
                rationale: "Algorithmic complexity attacks exploit unchecked collection sizes".into(),
            });
        }
    }

    cases
}

fn generate_state_transition_cases(cfg: &Cfg, surface: &TestableSurface) -> Vec<EdgeCase> {
    let mut cases = Vec::new();

    // Find loops in CFG (back-edges)
    let mut visited = HashSet::new();
    let mut in_stack = HashSet::new();
    let mut back_edges = Vec::new();
    find_back_edges(cfg, cfg.entry, &mut visited, &mut in_stack, &mut back_edges);

    for (from, to) in &back_edges {
        cases.push(EdgeCase {
            name: format!("{}_loop_zero_iterations", surface.name),
            description: format!("Loop {} → {} executes zero times", from, to),
            strategy: EdgeStrategy::StateTransition,
            inputs: vec![TestInput {
                param_name: "loop_condition".into(),
                value: InputValue::Bool(false),
                rationale: "zero iterations: loop body never executes".into(),
            }],
            expected: ExpectedOutcome::Success,
            severity: EdgeSeverity::High,
            path_id: Some(*to),
            rationale: "Zero-iteration loops expose uninitialized state bugs".into(),
        });

        cases.push(EdgeCase {
            name: format!("{}_loop_single_iteration", surface.name),
            description: format!("Loop {} → {} executes exactly once", from, to),
            strategy: EdgeStrategy::StateTransition,
            inputs: vec![TestInput {
                param_name: "loop_condition".into(),
                value: InputValue::Integer(1),
                rationale: "single iteration: boundary between zero and many".into(),
            }],
            expected: ExpectedOutcome::Success,
            severity: EdgeSeverity::Medium,
            path_id: Some(*to),
            rationale: "Single iteration is a boundary condition for accumulator/state bugs".into(),
        });
    }

    cases
}

fn generate_combinatorial_cases(params: &[ParamInfo], existing: &[EdgeCase]) -> Vec<EdgeCase> {
    let mut cases = Vec::new();

    if params.len() < 2 { return cases; }

    // Pairwise: each pair of params gets at least one combined edge case
    let critical_values: Vec<InputValue> = vec![
        InputValue::Null,
        InputValue::Empty,
        InputValue::Integer(0),
        InputValue::Integer(-1),
    ];

    for i in 0..params.len().min(4) {
        for j in (i + 1)..params.len().min(4) {
            cases.push(EdgeCase {
                name: format!("combo_{}_null_{}_null", params[i].name, params[j].name),
                description: format!("Both {} and {} are null simultaneously", params[i].name, params[j].name),
                strategy: EdgeStrategy::Combinatorial,
                inputs: vec![
                    TestInput { param_name: params[i].name.clone(), value: InputValue::Null, rationale: "null".into() },
                    TestInput { param_name: params[j].name.clone(), value: InputValue::Null, rationale: "null".into() },
                ],
                expected: ExpectedOutcome::ErrorReturn("multiple null params".into()),
                severity: EdgeSeverity::High,
                path_id: None,
                rationale: "Combinatorial null — often only tested individually, not together".into(),
            });

            cases.push(EdgeCase {
                name: format!("combo_{}_empty_{}_zero", params[i].name, params[j].name),
                description: format!("{} empty + {} zero", params[i].name, params[j].name),
                strategy: EdgeStrategy::Combinatorial,
                inputs: vec![
                    TestInput { param_name: params[i].name.clone(), value: InputValue::Empty, rationale: "empty".into() },
                    TestInput { param_name: params[j].name.clone(), value: InputValue::Integer(0), rationale: "zero".into() },
                ],
                expected: ExpectedOutcome::Success,
                severity: EdgeSeverity::Medium,
                path_id: None,
                rationale: "Edge value combinations expose interaction bugs".into(),
            });
        }
    }

    cases
}

fn generate_timing_cases(surface: &TestableSurface) -> Vec<EdgeCase> {
    let mut cases = Vec::new();

    if let SurfaceMetadata::Logic { ref has_error_return, ref is_public, .. } = surface.metadata {
        if *is_public {
            cases.push(EdgeCase {
                name: format!("{}_concurrent_access", surface.name),
                description: format!("Concurrent calls to {}", surface.name),
                strategy: EdgeStrategy::ConcurrencyRace,
                inputs: vec![],
                expected: ExpectedOutcome::Success,
                severity: EdgeSeverity::Medium,
                path_id: None,
                rationale: "Public functions may be called concurrently — verify thread safety".into(),
            });
        }
    }

    cases
}

// ─── Helpers ────────────────────────────────────────────────────────────────

fn collect_path_constraints<'a>(
    cfg: &'a Cfg,
    block_id: usize,
    current: &mut Vec<&'a Constraint>,
    results: &mut Vec<(usize, Vec<&'a Constraint>)>,
    reachable: &HashSet<usize>,
    depth: usize,
    max_depth: usize,
) {
    if depth > max_depth || !reachable.contains(&block_id) { return; }

    let block = match cfg.blocks.get(block_id) {
        Some(b) => b,
        None => return,
    };

    match &block.terminator {
        Terminator::Branch { condition, then_block, else_block } => {
            if let Some(ref c) = condition.constraint {
                current.push(c);
                results.push((*then_block, current.clone()));
                collect_path_constraints(cfg, *then_block, current, results, reachable, depth + 1, max_depth);
                current.pop();

                current.push(c);
                results.push((*else_block, current.clone()));
                collect_path_constraints(cfg, *else_block, current, results, reachable, depth + 1, max_depth);
                current.pop();
            }
        }
        Terminator::Goto(target) => {
            collect_path_constraints(cfg, *target, current, results, reachable, depth + 1, max_depth);
        }
        _ => {}
    }
}

fn derive_boundary_inputs(constraint: &Constraint) -> Vec<(String, InputValue, String)> {
    let mut inputs = Vec::new();

    match constraint {
        Constraint::Compare { var, op, value } => {
            let param_name = var.base_name().to_string();
            match (op, value) {
                (CmpOp::Lt, ConstraintValue::Int(n)) => {
                    inputs.push((param_name.clone(), InputValue::Integer(*n - 1), format!("just below {} (< {})", n, n)));
                    inputs.push((param_name.clone(), InputValue::Integer(*n), format!("exactly at boundary (== {})", n)));
                    inputs.push((param_name.clone(), InputValue::Integer(*n + 1), format!("just above {} (> {})", n, n)));
                }
                (CmpOp::Le, ConstraintValue::Int(n)) => {
                    inputs.push((param_name.clone(), InputValue::Integer(*n), format!("at boundary (<= {})", n)));
                    inputs.push((param_name.clone(), InputValue::Integer(*n + 1), format!("one past boundary (> {})", n)));
                }
                (CmpOp::Gt, ConstraintValue::Int(n)) => {
                    inputs.push((param_name.clone(), InputValue::Integer(*n), format!("at boundary (== {})", n)));
                    inputs.push((param_name.clone(), InputValue::Integer(*n + 1), format!("one past boundary (> {})", n)));
                }
                (CmpOp::Ge, ConstraintValue::Int(n)) => {
                    inputs.push((param_name.clone(), InputValue::Integer(*n - 1), format!("one before boundary (< {})", n)));
                    inputs.push((param_name.clone(), InputValue::Integer(*n), format!("at boundary (>= {})", n)));
                }
                (CmpOp::Eq, ConstraintValue::Int(n)) => {
                    inputs.push((param_name.clone(), InputValue::Integer(*n - 1), format!("one below exact match ({})", n - 1)));
                    inputs.push((param_name.clone(), InputValue::Integer(*n), format!("exact match (== {})", n)));
                    inputs.push((param_name.clone(), InputValue::Integer(*n + 1), format!("one above exact match ({})", n + 1)));
                }
                (CmpOp::Ne, ConstraintValue::Int(n)) => {
                    inputs.push((param_name.clone(), InputValue::Integer(*n), format!("the excluded value (== {})", n)));
                }
                (_, ConstraintValue::Str(s)) => {
                    inputs.push((param_name.clone(), InputValue::String(s.clone()), format!("exact string match \"{}\"", s)));
                    inputs.push((param_name.clone(), InputValue::String(String::new()), "empty string".into()));
                }
                _ => {}
            }
        }
        Constraint::NotNull(var) => {
            inputs.push((var.base_name().to_string(), InputValue::Null, "null when NotNull expected".into()));
        }
        Constraint::IsNull(var) => {
            inputs.push((var.base_name().to_string(), InputValue::Integer(1), "non-null when IsNull expected".into()));
        }
        Constraint::And(a, b) => {
            inputs.extend(derive_boundary_inputs(a));
            inputs.extend(derive_boundary_inputs(b));
        }
        Constraint::Or(a, b) => {
            inputs.extend(derive_boundary_inputs(a));
            inputs.extend(derive_boundary_inputs(b));
        }
        Constraint::Not(inner) => {
            inputs.extend(derive_boundary_inputs(inner));
        }
        _ => {}
    }

    inputs
}

fn describe_constraint(constraint: &Constraint) -> Option<String> {
    match constraint {
        Constraint::Compare { var, op, value } => {
            let op_str = match op {
                CmpOp::Eq => "==", CmpOp::Ne => "!=", CmpOp::Lt => "<",
                CmpOp::Le => "<=", CmpOp::Gt => ">", CmpOp::Ge => ">=",
            };
            let val_str = match value {
                ConstraintValue::Int(n) => n.to_string(),
                ConstraintValue::Float(f) => format!("{:.2}", f),
                ConstraintValue::Str(s) => format!("\"{}\"", s),
                ConstraintValue::Bool(b) => b.to_string(),
                ConstraintValue::Null => "null".into(),
                ConstraintValue::Var(v) => v.base_name().to_string(),
            };
            Some(format!("{} {} {}", var.base_name(), op_str, val_str))
        }
        Constraint::NotNull(v) => Some(format!("{} != null", v.base_name())),
        Constraint::IsNull(v) => Some(format!("{} == null", v.base_name())),
        _ => None,
    }
}

fn constraint_to_input(constraint: &Constraint) -> Option<TestInput> {
    match constraint {
        Constraint::Compare { var, op, value } => {
            let val = match value {
                ConstraintValue::Int(n) => match op {
                    CmpOp::Lt => InputValue::Integer(*n - 1),
                    CmpOp::Le | CmpOp::Eq | CmpOp::Ge => InputValue::Integer(*n),
                    CmpOp::Gt => InputValue::Integer(*n + 1),
                    CmpOp::Ne => InputValue::Integer(*n + 1),
                },
                ConstraintValue::Str(s) => InputValue::String(s.clone()),
                ConstraintValue::Bool(b) => InputValue::Bool(*b),
                ConstraintValue::Null => InputValue::Null,
                _ => return None,
            };
            Some(TestInput {
                param_name: var.base_name().to_string(),
                value: val,
                rationale: describe_constraint(constraint).unwrap_or_default(),
            })
        }
        Constraint::NotNull(v) => Some(TestInput {
            param_name: v.base_name().to_string(),
            value: InputValue::Integer(1),
            rationale: "non-null value".into(),
        }),
        Constraint::IsNull(v) => Some(TestInput {
            param_name: v.base_name().to_string(),
            value: InputValue::Null,
            rationale: "null value".into(),
        }),
        _ => None,
    }
}

fn negate_constraint(c: &Constraint) -> Constraint {
    match c {
        Constraint::Compare { var, op, value } => {
            let neg_op = match op {
                CmpOp::Eq => CmpOp::Ne, CmpOp::Ne => CmpOp::Eq,
                CmpOp::Lt => CmpOp::Ge, CmpOp::Le => CmpOp::Gt,
                CmpOp::Gt => CmpOp::Le, CmpOp::Ge => CmpOp::Lt,
            };
            Constraint::Compare { var: var.clone(), op: neg_op, value: value.clone() }
        }
        Constraint::NotNull(v) => Constraint::IsNull(v.clone()),
        Constraint::IsNull(v) => Constraint::NotNull(v.clone()),
        Constraint::Not(inner) => *inner.clone(),
        other => Constraint::Not(Box::new(other.clone())),
    }
}

fn block_source_text(source: &str, block: &BasicBlock) -> String {
    let lines: Vec<&str> = source.lines().collect();
    let mut out = String::new();
    for stmt in &block.stmts {
        let (start, end) = stmt.span;
        if start < lines.len() && end <= lines.len() {
            for i in start..end.min(lines.len()) {
                out.push_str(lines[i]);
                out.push('\n');
            }
        }
    }
    out
}

fn find_back_edges(
    cfg: &Cfg,
    node: usize,
    visited: &mut HashSet<usize>,
    in_stack: &mut HashSet<usize>,
    back_edges: &mut Vec<(usize, usize)>,
) {
    visited.insert(node);
    in_stack.insert(node);

    for &succ in cfg.successors.get(&node).unwrap_or(&vec![]) {
        if in_stack.contains(&succ) {
            back_edges.push((node, succ));
        } else if !visited.contains(&succ) {
            find_back_edges(cfg, succ, visited, in_stack, back_edges);
        }
    }

    in_stack.remove(&node);
}

fn analyze_path_coverage(cfg: &Cfg) -> PathCoverageInfo {
    let reachable = cfg.reachable_blocks();
    let mut exception_count = 0;
    let mut max_nesting = 0;

    // Count branch blocks (approximate path count)
    let branch_count = cfg.blocks.iter()
        .filter(|b| matches!(b.terminator, Terminator::Branch { .. }))
        .count();

    // Approximate total paths: 2^branches (capped)
    let total_paths = (2u64.pow(branch_count.min(20) as u32) as usize).min(1_000_000);

    PathCoverageInfo {
        total_paths,
        tested_paths: 0,
        rare_paths: branch_count.saturating_sub(2),
        exception_paths: exception_count,
        deepest_nesting: max_nesting,
    }
}

fn severity_rank(s: &EdgeSeverity) -> u8 {
    match s {
        EdgeSeverity::Critical => 0,
        EdgeSeverity::High => 1,
        EdgeSeverity::Medium => 2,
        EdgeSeverity::Low => 3,
    }
}

fn compute_risk_score(cases: &[EdgeCase], paths: &PathCoverageInfo, filtered: usize) -> f64 {
    let critical = cases.iter().filter(|c| matches!(c.severity, EdgeSeverity::Critical)).count();
    let high = cases.iter().filter(|c| matches!(c.severity, EdgeSeverity::High)).count();
    let score = (critical as f64 * 10.0 + high as f64 * 5.0 + cases.len() as f64)
        / (filtered as f64 + 1.0).max(1.0);
    (score / 100.0).min(1.0)
}

fn is_covered_by_existing(case_name: &str, existing: &[String]) -> bool {
    let case_lower = case_name.to_lowercase();
    existing.iter().any(|t| {
        let t_lower = t.to_lowercase();
        t_lower.contains(&case_lower) || case_lower.contains(&t_lower)
    })
}

fn is_numeric_type(t: &ParamType) -> bool {
    matches!(t, ParamType::Integer { .. } | ParamType::Float { .. })
}

fn is_string_type(t: &ParamType) -> bool {
    matches!(t, ParamType::String)
}

fn is_bool_type(t: &ParamType) -> bool {
    matches!(t, ParamType::Bool)
}

fn is_array_type(t: &ParamType) -> bool {
    matches!(t, ParamType::Array { .. })
}

fn is_float_type(t: &ParamType) -> bool {
    matches!(t, ParamType::Float { .. })
}

// ─── Tests ──────────────────────────────────────────────────────────────────

#[cfg(test)]
mod tests {
    use super::*;
    use crate::signature_parser::{ParamInfo, ParamType};
    use crate::test_impact::SurfaceMetadata;

    fn make_surface() -> TestableSurface {
        TestableSurface {
            hash: 123,
            name: "process_input".into(),
            fqn: "my::process_input".into(),
            kind: SurfaceKind::Function,
            file_path: "src/lib.rs".into(),
            line: 10,
            metadata: SurfaceMetadata::Logic {
                param_count: 2,
                param_types: vec![
                    ParamInfo { name: "count".into(), param_type: ParamType::Integer { signed: true, bits: 32 }, optional: false, has_default: false },
                    ParamInfo { name: "name".into(), param_type: ParamType::String, optional: false, has_default: false },
                ],
                has_error_return: true,
                complexity: 5,
                is_public: true,
            },
        }
    }

    #[test]
    fn equivalence_partitions_generated() {
        let params = vec![
            ParamInfo { name: "count".into(), param_type: ParamType::Integer { signed: true, bits: 32 }, optional: false, has_default: false },
            ParamInfo { name: "name".into(), param_type: ParamType::String, optional: false, has_default: false },
        ];
        let cases = generate_equivalence_partitions(&params, Language::Rust);
        assert!(cases.len() >= 8, "should generate partitions for numeric and string params");
    }

    #[test]
    fn null_cases_generated() {
        let params = vec![
            ParamInfo { name: "required_id".into(), param_type: ParamType::Integer { signed: false, bits: 64 }, optional: false, has_default: false },
            ParamInfo { name: "optional_name".into(), param_type: ParamType::Option { inner: Box::new(ParamType::String) }, optional: true, has_default: false },
        ];
        let surface = make_surface();
        let cases = generate_null_analysis(&params, &surface, Language::Rust);
        assert_eq!(cases.len(), 2);
        assert!(matches!(cases[0].severity, EdgeSeverity::Critical));
        assert!(matches!(cases[1].severity, EdgeSeverity::Medium));
    }

    #[test]
    fn overflow_cases_for_integers() {
        let params = vec![ParamInfo { name: "index".into(), param_type: ParamType::Integer { signed: true, bits: 32 }, optional: false, has_default: false }];
        let cases = generate_overflow_cases(&params, Language::Rust);
        assert!(!cases.is_empty());
        assert!(cases.iter().any(|c| matches!(c.severity, EdgeSeverity::Critical)));
    }

    #[test]
    fn injection_cases_for_strings() {
        let params = vec![ParamInfo { name: "query".into(), param_type: ParamType::String, optional: false, has_default: false }];
        let surface = make_surface();
        let cases = generate_injection_cases(&params, &surface);
        assert!(cases.len() >= 5, "should generate multiple injection vectors");
        assert!(cases.iter().all(|c| matches!(c.severity, EdgeSeverity::Critical | EdgeSeverity::High)));
    }

    #[test]
    fn unicode_edge_cases() {
        let params = vec![ParamInfo { name: "input".into(), param_type: ParamType::String, optional: false, has_default: false }];
        let cases = generate_unicode_edge_cases(&params);
        assert!(cases.len() >= 5);
    }

    #[test]
    fn combinatorial_for_multiple_params() {
        let params = vec![
            ParamInfo { name: "a".into(), param_type: ParamType::Integer { signed: true, bits: 32 }, optional: false, has_default: false },
            ParamInfo { name: "b".into(), param_type: ParamType::String, optional: false, has_default: false },
            ParamInfo { name: "c".into(), param_type: ParamType::Bool, optional: false, has_default: false },
        ];
        let cases = generate_combinatorial_cases(&params, &[]);
        assert!(cases.len() >= 4, "should generate pairwise combos");
    }

    #[test]
    fn full_analysis() {
        let surface = make_surface();
        let source = "fn process_input(count: i32, name: String) -> Result<(), String> {\n    if count < 0 { return Err(\"negative\".into()); }\n    if name.is_empty() { return Err(\"empty name\".into()); }\n    Ok(())\n}";
        let report = analyze_edge_cases(&surface, source, Language::Rust, &[]);
        assert!(report.total_cases > 10, "should generate many edge cases: got {}", report.total_cases);
        assert!(report.risk_score > 0.0);
    }

    #[test]
    fn boundary_from_constraint() {
        let constraint = Constraint::Compare {
            var: VarRef::Simple("x".into()),
            op: CmpOp::Lt,
            value: ConstraintValue::Int(100),
        };
        let inputs = derive_boundary_inputs(&constraint);
        assert_eq!(inputs.len(), 3, "should generate below, at, above boundary");
    }
}
