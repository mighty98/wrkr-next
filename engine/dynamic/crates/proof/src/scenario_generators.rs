//! Generators for test types not covered by existing modules.
//! Each function produces TestScenario IR that the interpreter compiles to code.

use crate::design_mapping::{DesignMapping, DesignSource, RecordedStep, StepAction};
use crate::scenario::*;
use wrkr_core::graph::Graph;
use wrkr_core::symbol::{Annotation, Kind, RouteMeta, Symbol};
use wrkr_parser::Language;
use std::path::Path;

/// Generate property-based test scenarios for pure functions.
/// Identifies functions with numeric/string params and generates forall-quantified checks.
pub fn generate_property_scenarios(graph: &Graph) -> Vec<TestScenario> {
    let mut scenarios = Vec::new();
    for sym in graph.all_symbols() {
        if !matches!(sym.kind, Kind::Function | Kind::Method) {
            continue;
        }
        let file_path = graph.file_path(sym.file_id).unwrap_or_default();
        let path = Path::new(&file_path);
        if Language::from_path(path).is_none() {
            continue;
        }
        let source = sym.source();
        if is_likely_impure(&source, &sym.name) {
            continue;
        }
        let target = target_info(graph, &sym, TargetKind::Function);
        let properties = infer_properties(&sym.name, &source);
        let properties_empty = properties.is_empty();
        for (prop, desc) in properties {
            scenarios.push(TestScenario {
                name: format!("{}_property_{}", sanitize_name(&sym.name), sanitize_name(&prop)),
                test_type: TestType::Property,
                target: target.clone(),
                steps: vec![ScenarioStep::FunctionCall {
                    name: sym.fqn.clone(),
                    args: representative_args(&source),
                    expectation: Some(Expectation::PropertyCheck {
                        property: prop,
                        description: Some(desc),
                    }),
                }],
                meta: Some(ScenarioMeta {
                    generator: Some("generate_property_scenarios".to_string()),
                    confidence: Some(0.7),
                    tags: vec!["property".to_string(), "pure".to_string()],
                }),
            });
        }
        if properties_empty {
            scenarios.push(TestScenario {
                name: format!("{}_property_idempotent", sanitize_name(&sym.name)),
                test_type: TestType::Property,
                target,
                steps: vec![ScenarioStep::FunctionCall {
                    name: sym.fqn.clone(),
                    args: representative_args(&source),
                    expectation: Some(Expectation::PropertyCheck {
                        property: "result is deterministic for same input".to_string(),
                        description: Some("Pure function produces same output for same input".to_string()),
                    }),
                }],
                meta: Some(ScenarioMeta {
                    generator: Some("generate_property_scenarios".to_string()),
                    confidence: Some(0.6),
                    tags: vec!["property".to_string()],
                }),
            });
        }
    }
    scenarios
}

/// Generate regression test scenarios from recent code changes.
/// Captures current behavior as snapshot, generates tests that verify it.
pub fn generate_regression_scenarios(graph: &Graph, changed_symbols: &[u64]) -> Vec<TestScenario> {
    let mut scenarios = Vec::new();
    for hash in changed_symbols {
        let Some(sym) = graph.get(*hash) else { continue };
        let sym = sym.clone();
        let file_path = graph.file_path(sym.file_id).unwrap_or_default();
        let target = target_info(graph, &sym, target_kind_for_symbol(sym.kind));
        match sym.kind {
            Kind::Function | Kind::Method => {
                let source = sym.source();
                scenarios.push(TestScenario {
                    name: format!("regression_{}_{}", sanitize_name(&sym.name), hash % 10000),
                    test_type: TestType::Regression,
                    target: target.clone(),
                    steps: vec![ScenarioStep::FunctionCall {
                        name: sym.fqn.clone(),
                        args: representative_args(&source),
                        expectation: Some(Expectation::MatchesSnapshot {
                            snapshot_id: format!("regression_{}", hash),
                            kind: SnapshotKind::Output,
                        }),
                    }],
                    meta: Some(ScenarioMeta {
                        generator: Some("generate_regression_scenarios".to_string()),
                        confidence: Some(0.85),
                        tags: vec!["regression".to_string(), "snapshot".to_string()],
                    }),
                });
            }
            Kind::Route => {
                if let Some(route_meta) = extract_route_meta(&sym) {
                    let url = format!("/{}", route_meta.path.trim_start_matches('/'));
                    scenarios.push(TestScenario {
                        name: format!(
                            "regression_api_{}_{}_{}",
                            route_meta.method,
                            sanitize_name(&route_meta.path),
                            hash % 10000
                        ),
                        test_type: TestType::Regression,
                        target,
                        steps: vec![ScenarioStep::HttpRequest {
                            method: route_meta.method.clone(),
                            url,
                            headers: None,
                            body: None,
                            expectation: Some(HttpExpectation {
                                status_code: Some(200),
                                headers: None,
                                body_matches: None,
                            }),
                        }],
                        meta: Some(ScenarioMeta {
                            generator: Some("generate_regression_scenarios".to_string()),
                            confidence: Some(0.85),
                            tags: vec!["regression".to_string(), "api".to_string(), "snapshot".to_string()],
                        }),
                    });
                }
            }
            Kind::Component => {
                scenarios.push(TestScenario {
                    name: format!("regression_visual_{}_{}", sanitize_name(&sym.name), hash % 10000),
                    test_type: TestType::Regression,
                    target,
                    steps: vec![ScenarioStep::Browser(BrowserAction::Screenshot {
                        name: Some(format!("regression_{}", hash)),
                    })],
                    meta: Some(ScenarioMeta {
                        generator: Some("generate_regression_scenarios".to_string()),
                        confidence: Some(0.8),
                        tags: vec!["regression".to_string(), "visual".to_string()],
                    }),
                });
            }
            _ => {}
        }
    }
    scenarios
}

/// Generate smoke test scenarios for critical paths.
/// Identifies entry points (main, routes, exports) and generates basic health checks.
pub fn generate_smoke_scenarios(graph: &Graph) -> Vec<TestScenario> {
    let mut scenarios = Vec::new();
    for sym in graph.all_symbols() {
        match sym.kind {
            Kind::Route => {
                if let Some(route_meta) = extract_route_meta(&sym) {
                    let target = target_info(graph, &sym, TargetKind::Route);
                    let url = format!("/{}", route_meta.path.trim_start_matches('/'));
                    scenarios.push(TestScenario {
                        name: format!(
                            "smoke_{}_{}",
                            route_meta.method.to_lowercase(),
                            sanitize_name(&route_meta.path)
                        ),
                        test_type: TestType::Smoke,
                        target,
                        steps: vec![ScenarioStep::HttpRequest {
                            method: route_meta.method.clone(),
                            url,
                            headers: None,
                            body: None,
                            expectation: Some(HttpExpectation {
                                status_code: Some(200),
                                headers: None,
                                body_matches: None,
                            }),
                        }],
                        meta: Some(ScenarioMeta {
                            generator: Some("generate_smoke_scenarios".to_string()),
                            confidence: Some(0.9),
                            tags: vec!["smoke".to_string(), "health".to_string()],
                        }),
                    });
                }
            }
            Kind::Module => {
                let target = target_info(graph, &sym, TargetKind::Function);
                scenarios.push(TestScenario {
                    name: format!("smoke_import_{}", sanitize_name(&sym.name)),
                    test_type: TestType::Smoke,
                    target,
                    steps: vec![ScenarioStep::Assert {
                        expression: format!("import('{}')", sym.fqn),
                        expectation: Expectation::DoesNotPanic,
                    }],
                    meta: Some(ScenarioMeta {
                        generator: Some("generate_smoke_scenarios".to_string()),
                        confidence: Some(0.7),
                        tags: vec!["smoke".to_string(), "import".to_string()],
                    }),
                });
            }
            _ => {
                if sym.name == "main" && matches!(sym.kind, Kind::Function | Kind::Method) {
                    let target = target_info(graph, &sym, TargetKind::Function);
                    scenarios.push(TestScenario {
                        name: "smoke_main_invocation".to_string(),
                        test_type: TestType::Smoke,
                        target,
                        steps: vec![ScenarioStep::FunctionCall {
                            name: sym.fqn.clone(),
                            args: vec![],
                            expectation: Some(Expectation::DoesNotPanic),
                        }],
                        meta: Some(ScenarioMeta {
                            generator: Some("generate_smoke_scenarios".to_string()),
                            confidence: Some(0.8),
                            tags: vec!["smoke".to_string(), "main".to_string()],
                        }),
                    });
                }
            }
        }
    }
    scenarios
}

/// Generate config validation test scenarios.
/// Checks for environment variables, config files, default values.
pub fn generate_config_scenarios(graph: &Graph) -> Vec<TestScenario> {
    let mut scenarios = Vec::new();
    for sym in graph.all_symbols() {
        if sym.kind != Kind::ConfigEntry {
            continue;
        }
        let config_meta = extract_config_meta(&sym);
        let target = target_info(graph, &sym, TargetKind::Function);
        scenarios.push(TestScenario {
            name: format!("config_{}_defined", config_meta.key),
            test_type: TestType::Config,
            target: target.clone(),
            steps: vec![ScenarioStep::Assert {
                expression: format!("config.{}", config_meta.key),
                expectation: Expectation::DoesNotPanic,
            }],
            meta: Some(ScenarioMeta {
                generator: Some("generate_config_scenarios".to_string()),
                confidence: Some(0.8),
                tags: vec!["config".to_string(), "validation".to_string()],
            }),
        });
        if config_meta.has_default {
            scenarios.push(TestScenario {
                name: format!("config_{}_default_sane", config_meta.key),
                test_type: TestType::Config,
                target,
                steps: vec![ScenarioStep::Assert {
                    expression: format!("load_config_with_defaults().{}", config_meta.key),
                    expectation: Expectation::DoesNotPanic,
                }],
                meta: Some(ScenarioMeta {
                    generator: Some("generate_config_scenarios".to_string()),
                    confidence: Some(0.7),
                    tags: vec!["config".to_string(), "default".to_string()],
                }),
            });
        }
    }
    scenarios
}

/// Generate accessibility test scenarios for UI components.
/// Uses axe-core checks via Playwright.
pub fn generate_accessibility_scenarios(graph: &Graph, base_url: &str) -> Vec<TestScenario> {
    let mut scenarios = Vec::new();
    for sym in graph.all_symbols() {
        if sym.kind != Kind::Component {
            continue;
        }
        let target = target_info(graph, &sym, TargetKind::Component);
        let component_url = component_url(base_url, &sym.name, &sym.fqn);
        scenarios.push(TestScenario {
            name: format!("a11y_{}", sanitize_name(&sym.name)),
            test_type: TestType::Accessibility,
            target,
            steps: vec![
                ScenarioStep::Browser(BrowserAction::Navigate {
                    url: component_url.clone(),
                }),
                ScenarioStep::Browser(BrowserAction::CheckA11y {
                    rules: Some(vec![
                        "color-contrast".to_string(),
                        "heading-order".to_string(),
                        "image-alt".to_string(),
                        "label".to_string(),
                        "button-name".to_string(),
                    ]),
                }),
            ],
            meta: Some(ScenarioMeta {
                generator: Some("generate_accessibility_scenarios".to_string()),
                confidence: Some(0.85),
                tags: vec!["accessibility".to_string(), "axe".to_string()],
            }),
        });
    }
    scenarios
}

/// Generate visual regression test scenarios for UI components.
/// Uses Playwright screenshots with baseline comparison.
pub fn generate_visual_scenarios(graph: &Graph, base_url: &str) -> Vec<TestScenario> {
    let mut scenarios = Vec::new();
    for sym in graph.all_symbols() {
        if sym.kind != Kind::Component {
            continue;
        }
        let target = target_info(graph, &sym, TargetKind::Component);
        let component_url = component_url(base_url, &sym.name, &sym.fqn);
        scenarios.push(TestScenario {
            name: format!("visual_{}", sanitize_name(&sym.name)),
            test_type: TestType::Visual,
            target,
            steps: vec![
                ScenarioStep::Browser(BrowserAction::Navigate {
                    url: component_url,
                }),
                ScenarioStep::Browser(BrowserAction::Screenshot {
                    name: Some(format!("{}_baseline", sanitize_name(&sym.name))),
                }),
                ScenarioStep::Assert {
                    expression: "screenshot matches baseline".to_string(),
                    expectation: Expectation::MatchesSnapshot {
                        snapshot_id: format!("visual_{}", sanitize_name(&sym.name)),
                        kind: SnapshotKind::Visual,
                    },
                },
            ],
            meta: Some(ScenarioMeta {
                generator: Some("generate_visual_scenarios".to_string()),
                confidence: Some(0.85),
                tags: vec!["visual".to_string(), "screenshot".to_string()],
            }),
        });
    }
    scenarios
}

// ── Helpers ─────────────────────────────────────────────────────────────────

fn target_info(graph: &Graph, sym: &Symbol, kind: TargetKind) -> Option<TargetInfo> {
    let file_path = graph.file_path(sym.file_id).unwrap_or_default();
    Some(TargetInfo {
        kind,
        name: sym.name.clone(),
        file_path: if file_path.is_empty() { None } else { Some(file_path) },
        line: Some(sym.start),
    })
}

fn target_kind_for_symbol(kind: Kind) -> TargetKind {
    match kind {
        Kind::Route => TargetKind::Route,
        Kind::Component => TargetKind::Component,
        _ => TargetKind::Function,
    }
}

fn sanitize_name(s: &str) -> String {
    s.chars()
        .map(|c| if c.is_alphanumeric() || c == '_' || c == '-' { c } else { '_' })
        .collect()
}

fn is_likely_impure(source: &str, _name: &str) -> bool {
    let impure_indicators = [
        "fetch(", "axios.", "http.", "request(", "write(", "read(", "open(",
        "exec(", "spawn(", "database", "db.", "query(", "mutate", "dispatch(",
        "localStorage", "sessionStorage", "document.", "window.",
    ];
    let source_lower = source.to_lowercase();
    impure_indicators.iter().any(|&ind| source_lower.contains(ind))
}

fn infer_properties(name: &str, source: &str) -> Vec<(String, String)> {
    let mut props = Vec::new();
    let name_lower = name.to_lowercase();
    let source_lower = source.to_lowercase();
    if name_lower.contains("abs") || name_lower.contains("length") || name_lower.contains("norm") {
        props.push((
            "result >= 0 for non-negative input".to_string(),
            "Non-negative output for non-negative input".to_string(),
        ));
    }
    if name_lower.contains("trim") || name_lower.contains("lower") || name_lower.contains("upper")
        || source_lower.contains("len()") || source_lower.contains(".length")
    {
        props.push((
            "result.len() <= input.len()".to_string(),
            "String transform does not lengthen".to_string(),
        ));
    }
    if name_lower.contains("idempotent") || name_lower.contains("normalize") {
        props.push((
            "f(f(x)) == f(x)".to_string(),
            "Idempotent: applying twice equals applying once".to_string(),
        ));
    }
    if name_lower.contains("add") || name_lower.contains("sum") || name_lower.contains("mul") {
        props.push((
            "commutative: f(a,b) == f(b,a)".to_string(),
            "Commutative for numeric operations".to_string(),
        ));
    }
    props
}

fn representative_args(source: &str) -> Vec<ScenarioValue> {
    if source.contains("i32") || source.contains("i64") || source.contains("int") {
        return vec![ScenarioValue::Int(0), ScenarioValue::Int(1)];
    }
    if source.contains("f64") || source.contains("float") || source.contains("double") {
        return vec![ScenarioValue::Float(0.0), ScenarioValue::Float(1.0)];
    }
    if source.contains("&str") || source.contains("String") || source.contains("str") {
        return vec![ScenarioValue::String("test".to_string())];
    }
    if source.contains("bool") || source.contains("Bool") {
        return vec![ScenarioValue::Bool(true)];
    }
    vec![ScenarioValue::Int(0)]
}

fn extract_route_meta(sym: &Symbol) -> Option<RouteMeta> {
    sym.annotations.iter().find_map(|a| {
        if let Annotation::RouteMeta(m) = a {
            Some(m.clone())
        } else {
            None
        }
    })
}

fn extract_config_meta(sym: &Symbol) -> ConfigMetaExtracted {
    sym.annotations.iter().find_map(|a| {
        if let Annotation::ConfigMeta(m) = a {
            Some(ConfigMetaExtracted {
                key: m.key.clone(),
                has_default: m.default_value.is_some(),
                config_type: m.config_type.clone(),
            })
        } else {
            None
        }
    }).unwrap_or_else(|| ConfigMetaExtracted {
        key: sym.name.clone(),
        has_default: false,
        config_type: "string".to_string(),
    })
}

struct ConfigMetaExtracted {
    key: String,
    has_default: bool,
    config_type: String,
}

fn component_url(base_url: &str, name: &str, fqn: &str) -> String {
    let base = base_url.trim_end_matches('/');
    let path = if fqn.contains("::") || fqn.contains(".") {
        fqn.replace("::", "/").replace('.', "/")
    } else {
        name.to_lowercase().replace('_', "-")
    };
    format!("{}/{}", base, path.trim_start_matches('/'))
}

/// Generate design fidelity test scenarios from DesignMappings.
pub fn generate_design_fidelity_scenarios(mappings: &[DesignMapping]) -> Vec<TestScenario> {
    let mut scenarios = Vec::new();

    for mapping in mappings {
        for viewport in &mapping.viewports {
            for browser in &mapping.browsers {
                let mut steps = Vec::new();

                // Setup: replay recorded steps to reach state
                for recorded in &mapping.steps {
                    let step = match &recorded.action {
                        StepAction::Navigate { url } => ScenarioStep::Browser(BrowserAction::Navigate {
                            url: url.clone(),
                        }),
                        StepAction::Click => ScenarioStep::Browser(BrowserAction::Click {
                            selector: recorded.selector.clone(),
                        }),
                        StepAction::Fill => ScenarioStep::Browser(BrowserAction::Fill {
                            selector: recorded.selector.clone(),
                            value: recorded.value.clone().unwrap_or_default(),
                        }),
                        StepAction::Hover => ScenarioStep::Browser(BrowserAction::Hover {
                            selector: recorded.selector.clone(),
                        }),
                        StepAction::Wait { ms } => ScenarioStep::Wait {
                            condition: WaitCondition::Timeout,
                            timeout_ms: Some(*ms),
                        },
                        _ => continue,
                    };
                    steps.push(step);
                }

                // Then: take screenshot for comparison
                steps.push(ScenarioStep::Browser(BrowserAction::Screenshot {
                    name: Some(format!(
                        "{}-{}-{:?}",
                        mapping.name,
                        viewport.name,
                        format!("{:?}", browser)
                    )),
                }));

                // Assert: fidelity score above threshold
                let threshold = mapping.profile.pixel_threshold();
                steps.push(ScenarioStep::Assert {
                    expression: format!(
                        "fidelity_score('{}') >= {}",
                        mapping.id,
                        100.0 - threshold
                    ),
                    expectation: Expectation::PropertyCheck {
                        property: "fidelity threshold".to_string(),
                        description: Some(format!(
                            "Design fidelity score must be >= {}",
                            100.0 - threshold
                        )),
                    },
                });

                let source_name = match &mapping.source {
                    DesignSource::Figma { node_name, .. } => format!("figma:{}", node_name),
                    DesignSource::Baseline { .. } => "baseline".to_string(),
                };

                scenarios.push(TestScenario {
                    name: format!(
                        "design-fidelity-{}-{}-{:?}",
                        mapping.name,
                        viewport.name,
                        format!("{:?}", browser)
                    ),
                    test_type: TestType::Visual,
                    target: Some(TargetInfo {
                        kind: TargetKind::Component,
                        name: mapping.name.clone(),
                        file_path: Some(mapping.target_url.clone()),
                        line: None,
                    }),
                    steps,
                    meta: Some(ScenarioMeta {
                        generator: Some("design_fidelity".to_string()),
                        confidence: Some(0.95),
                        tags: vec![
                            "visual".to_string(),
                            "design-fidelity".to_string(),
                            viewport.name.clone(),
                        ],
                    }),
                });
            }
        }
    }
    scenarios
}
