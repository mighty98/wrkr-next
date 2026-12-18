//! Contract-driven test generation.
//!
//! Converts `AnnotatedContract` clauses into real, runnable test files
//! per language. Each contract clause becomes one test case.
//! Uses the existing `GeneratedTest` struct for output compatibility.

use crate::contract::*;
use crate::harness::{derive_rust_import, derive_python_import, derive_node_import, derive_go_package};
use crate::scenario::{
    Expectation, ScenarioMeta, ScenarioStep, TargetInfo, TargetKind, TestScenario, TestType,
};
use crate::testgen::GeneratedTest;
use wrkr_parser::Language;

/// Project context for generating real import paths.
#[derive(Debug, Clone, Default)]
pub struct ContractTestContext {
    pub project_root: Option<String>,
    pub fqn_map: std::collections::HashMap<u64, String>,
}

/// Generate test files from a collection of contracts.
pub fn generate_contract_tests(
    contracts: &[AnnotatedContract],
    lang: Language,
) -> Vec<GeneratedTest> {
    generate_contract_tests_with_context(contracts, lang, &ContractTestContext::default())
}

/// Generate test files with project context for real imports.
pub fn generate_contract_tests_with_context(
    contracts: &[AnnotatedContract],
    lang: Language,
    ctx: &ContractTestContext,
) -> Vec<GeneratedTest> {
    contracts
        .iter()
        .filter_map(|c| generate_tests_for_contract(c, lang, ctx))
        .collect()
}

/// Generate a test file for a single contract.
fn generate_tests_for_contract(
    contract: &AnnotatedContract,
    lang: Language,
    ctx: &ContractTestContext,
) -> Option<GeneratedTest> {
    let tests = match lang {
        Language::Rust => emit_rust_tests(contract),
        Language::Python => emit_python_tests(contract),
        Language::TypeScript | Language::Tsx => emit_ts_tests(contract),
        Language::Go => emit_go_tests(contract),
        Language::Java => emit_java_tests(contract),
        _ => return None,
    };

    if tests.is_empty() {
        return None;
    }

    let test_count = tests.len();
    let fqn = ctx.fqn_map.get(&contract.symbol_hash).map(|s| s.as_str());
    let import_line = derive_import(lang, &contract.file_path, &contract.symbol_name, fqn, ctx);

    let content = match lang {
        Language::Rust => format_rust_file(&contract.symbol_name, &tests, &import_line),
        Language::Python => format_python_file(&contract.symbol_name, &tests, &import_line),
        Language::TypeScript | Language::Tsx => format_ts_file(&contract.symbol_name, &tests, &import_line),
        Language::Go => format_go_file(&contract.symbol_name, &tests, &import_line),
        Language::Java => format_java_file(&contract.symbol_name, &tests, &import_line),
        _ => return None,
    };

    let ext = match lang {
        Language::Rust => "rs",
        Language::Python => "py",
        Language::TypeScript | Language::Tsx => "ts",
        Language::Go => "go",
        Language::Java => "java",
        _ => "txt",
    };

    let base_path = contract.file_path
        .rsplit_once('.')
        .map(|(b, _)| b)
        .unwrap_or(&contract.file_path);

    Some(GeneratedTest {
        file_path: format!("{}_contract_test.{}", base_path, ext),
        content,
        lang,
        test_count,
        covers_crashes: false,
    })
}

struct TestCase {
    name: String,
    body: String,
}

fn emit_rust_tests(contract: &AnnotatedContract) -> Vec<TestCase> {
    let fn_name = &contract.symbol_name;
    let mut cases = Vec::new();

    for pre in &contract.preconditions {
        let case = match &pre.condition {
            Precondition::ParamNonNull { param } => Some(TestCase {
                name: format!("contract_{}_nonnull_{}", fn_name, param),
                body: format!(
                    "    let result = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {{ {fn_name}(None); }}));\n    assert!(result.is_err(), \"ParamNonNull: function must panic or return Err when given None\");",
                ),
            }),
            Precondition::ParamRange { param, min, max } => {
                let max_val = if *max == i64::MAX { 1000 } else { *max };
                Some(TestCase {
                    name: format!("contract_{}_range_{}", fn_name, param),
                    body: format!(
                        "    let r_min = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {{ {fn_name}({min}); }}));\n    assert!(r_min.is_ok(), \"function should not panic on min value {min}\");\n    let r_max = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {{ {fn_name}({max_val}); }}));\n    assert!(r_max.is_ok(), \"function should not panic on max value {max_val}\");",
                    ),
                })
            }
            Precondition::ParamNonEmpty { param } => Some(TestCase {
                name: format!("contract_{}_nonempty_{}", fn_name, param),
                body: format!(
                    "    let result = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {{ {fn_name}(\"\"); }}));\n    assert!(result.is_err(), \"ParamNonEmpty: function must panic when given empty string\");",
                ),
            }),
            _ => None,
        };
        if let Some(c) = case {
            cases.push(c);
        }
    }

    for post in &contract.postconditions {
        let case = match &post.condition {
            Postcondition::NeverPanics => Some(TestCase {
                name: format!("contract_{}_never_panics", fn_name),
                body: format!(
                    "    let result = std::panic::catch_unwind(|| {{ let _ = {fn_name}(Default::default()); }});\n    assert!(result.is_ok(), \"function should not panic\");",
                ),
            }),
            Postcondition::AlwaysReturnsOk => Some(TestCase {
                name: format!("contract_{}_always_ok", fn_name),
                body: format!(
                    "    let result = {fn_name}(Default::default());\n    assert!(result.is_ok(), \"function should return Ok\");",
                ),
            }),
            Postcondition::ReturnNonEmpty => Some(TestCase {
                name: format!("contract_{}_return_nonempty", fn_name),
                body: format!(
                    "    let result = {fn_name}(Default::default());\n    assert!(!result.is_empty(), \"return should not be empty\");",
                ),
            }),
            Postcondition::ReturnRange { min, max } => {
                let max_val = if *max == i64::MAX { 1000 } else { *max };
                Some(TestCase {
                    name: format!("contract_{}_return_range", fn_name),
                    body: format!(
                        "    let result = {fn_name}(Default::default());\n    assert!(({min}..={max_val}).contains(&result), \"return {{result:?}} should be in range [{min}..={max_val}]\");",
                    ),
                })
            }
            _ => None,
        };
        if let Some(c) = case {
            cases.push(c);
        }
    }

    cases
}

fn emit_python_tests(contract: &AnnotatedContract) -> Vec<TestCase> {
    let fn_name = &contract.symbol_name;
    let mut cases = Vec::new();

    for pre in &contract.preconditions {
        let case = match &pre.condition {
            Precondition::ParamNonNull { param } => Some(TestCase {
                name: format!("test_{}_nonnull_{}", fn_name, param),
                body: format!(
                    "    with pytest.raises((TypeError, ValueError, AttributeError)):\n        {fn_name}(None)",
                ),
            }),
            Precondition::ParamRange { param, min, max } => {
                let max_val = if *max == i64::MAX { 1000 } else { *max };
                Some(TestCase {
                    name: format!("test_{}_range_{}", fn_name, param),
                    body: format!(
                        "    try:\n        {fn_name}({min})\n        {fn_name}({max_val})\n    except Exception as e:\n        pytest.fail(f\"ParamRange: function should not raise on min/max: {{e}}\")",
                    ),
                })
            }
            Precondition::ParamNonEmpty { param } => Some(TestCase {
                name: format!("test_{}_nonempty_{}", fn_name, param),
                body: format!(
                    "    with pytest.raises((ValueError, TypeError, AttributeError)):\n        {fn_name}(\"\")",
                ),
            }),
            _ => None,
        };
        if let Some(c) = case {
            cases.push(c);
        }
    }

    for post in &contract.postconditions {
        let case = match &post.condition {
            Postcondition::NeverPanics => Some(TestCase {
                name: format!("test_{}_never_raises", fn_name),
                body: format!(
                    "    try:\n        {fn_name}(0)\n    except Exception as e:\n        pytest.fail(f\"function should not raise: {{e}}\")",
                ),
            }),
            Postcondition::AlwaysReturnsOk => Some(TestCase {
                name: format!("test_{}_always_ok", fn_name),
                body: format!(
                    "    result = {fn_name}(0)\n    assert result is not None, \"function should return Ok/success value\"\n    if hasattr(result, 'is_ok') and callable(getattr(result, 'is_ok')):\n        assert result.is_ok(), \"function should return Ok variant\"\n    elif isinstance(result, (tuple, list)) and len(result) >= 2:\n        assert result[0] is True or result[0] == 'ok', \"function should return (ok, value) success\"",
                ),
            }),
            Postcondition::ReturnNonEmpty => Some(TestCase {
                name: format!("test_{}_return_nonempty", fn_name),
                body: format!(
                    "    result = {fn_name}(0)\n    assert result is not None, \"return value should not be None\"\n    assert len(result) > 0, \"return value should not be empty\"",
                ),
            }),
            Postcondition::ReturnRange { min, max } => {
                let max_val = if *max == i64::MAX { 1000 } else { *max };
                Some(TestCase {
                    name: format!("test_{}_return_range", fn_name),
                    body: format!(
                        "    result = {fn_name}(0)\n    assert result is not None, \"return value should not be None\"\n    assert {min} <= result <= {max_val}, f\"return {{result}} should be in range [{min}, {max_val}]\"",
                    ),
                })
            }
            _ => None,
        };
        if let Some(c) = case {
            cases.push(c);
        }
    }

    cases
}

fn emit_ts_tests(contract: &AnnotatedContract) -> Vec<TestCase> {
    let fn_name = &contract.symbol_name;
    let mut cases = Vec::new();

    for pre in &contract.preconditions {
        let case = match &pre.condition {
            Precondition::ParamNonNull { param } => Some(TestCase {
                name: format!("{} rejects null {}", fn_name, param),
                body: format!(
                    "    expect(() => {fn_name}(null)).toThrow();",
                ),
            }),
            Precondition::ParamRange { param, min, max } => {
                let max_val = if *max == i64::MAX { 1000 } else { *max };
                Some(TestCase {
                    name: format!("{} accepts {} in [{}, {}]", fn_name, param, min, max_val),
                    body: format!(
                        "    expect(() => {fn_name}({min})).not.toThrow();\n    expect(() => {fn_name}({max_val})).not.toThrow();",
                    ),
                })
            }
            Precondition::ParamNonEmpty { param } => Some(TestCase {
                name: format!("{} rejects empty {}", fn_name, param),
                body: format!(
                    "    expect(() => {fn_name}(\"\")).toThrow();",
                ),
            }),
            _ => None,
        };
        if let Some(c) = case {
            cases.push(c);
        }
    }

    for post in &contract.postconditions {
        let case = match &post.condition {
            Postcondition::NeverPanics => Some(TestCase {
                name: format!("{} does not throw", fn_name),
                body: format!("    expect(() => {fn_name}(0)).not.toThrow();"),
            }),
            Postcondition::ReturnNonEmpty => Some(TestCase {
                name: format!("{} returns non-empty", fn_name),
                body: format!("    const result = {fn_name}(0);\n    expect(result).not.toBeNull();\n    expect(result).not.toBeUndefined();\n    expect(result.length).toBeGreaterThan(0);"),
            }),
            Postcondition::ReturnRange { min, max } => {
                let max_val = if *max == i64::MAX { 1000 } else { *max };
                Some(TestCase {
                    name: format!("{} returns value in range [{}, {}]", fn_name, min, max_val),
                    body: format!(
                        "    const result = {fn_name}(0);\n    expect(typeof result).toBe('number');\n    expect(result).toBeGreaterThanOrEqual({min});\n    expect(result).toBeLessThanOrEqual({max_val});",
                    ),
                })
            }
            _ => None,
        };
        if let Some(c) = case {
            cases.push(c);
        }
    }

    cases
}

fn emit_go_tests(contract: &AnnotatedContract) -> Vec<TestCase> {
    let fn_name = &contract.symbol_name;
    let mut cases = Vec::new();

    for pre in &contract.preconditions {
        let case = match &pre.condition {
            Precondition::ParamRange { param, min, max } => {
                let max_val = if *max == i64::MAX { 1000 } else { *max };
                Some(TestCase {
                    name: format!("TestContract{}Range{}", capitalize(fn_name), capitalize(param)),
                    body: format!(
                        "\tdefer func() {{\n\t\tif r := recover(); r != nil {{\n\t\t\tt.Errorf(\"{fn_name} panicked on ParamRange: %v\", r)\n\t\t}}\n\t}}()\n\t_ = {fn_name}({min})\n\t_ = {fn_name}({max_val})",
                    ),
                })
            }
            _ => None,
        };
        if let Some(c) = case {
            cases.push(c);
        }
    }

    for post in &contract.postconditions {
        let case = match &post.condition {
            Postcondition::NeverPanics => Some(TestCase {
                name: format!("TestContract{}NeverPanics", capitalize(fn_name)),
                body: format!(
                    "\tdefer func() {{\n\t\tif r := recover(); r != nil {{\n\t\t\tt.Errorf(\"{fn_name} panicked: %v\", r)\n\t\t}}\n\t}}()\n\t_ = {fn_name}(0)",
                ),
            }),
            _ => None,
        };
        if let Some(c) = case {
            cases.push(c);
        }
    }

    cases
}

fn emit_java_tests(contract: &AnnotatedContract) -> Vec<TestCase> {
    let fn_name = &contract.symbol_name;
    let mut cases = Vec::new();

    for pre in &contract.preconditions {
        let case = match &pre.condition {
            Precondition::ParamNonNull { param } => Some(TestCase {
                name: format!("testContract{}NonNull{}", capitalize(fn_name), capitalize(param)),
                body: format!(
                    "        assertThrows(NullPointerException.class, () -> {fn_name}(null));",
                ),
            }),
            Precondition::ParamRange { param, min, max } => {
                let max_val = if *max == i64::MAX { 1000 } else { *max };
                Some(TestCase {
                    name: format!("testContract{}Range{}", capitalize(fn_name), capitalize(param)),
                    body: format!(
                        "        assertDoesNotThrow(() -> {fn_name}({min}));\n        assertDoesNotThrow(() -> {fn_name}({max_val}));",
                    ),
                })
            }
            _ => None,
        };
        if let Some(c) = case {
            cases.push(c);
        }
    }

    cases
}

fn capitalize(s: &str) -> String {
    let mut chars = s.chars();
    match chars.next() {
        None => String::new(),
        Some(c) => c.to_uppercase().collect::<String>() + chars.as_str(),
    }
}

fn derive_import(
    lang: Language,
    file_path: &str,
    fn_name: &str,
    fqn: Option<&str>,
    ctx: &ContractTestContext,
) -> Option<String> {
    match lang {
        Language::Rust => {
            derive_rust_import(file_path, fqn, fn_name)
                .map(|path| format!("use {};", path))
        }
        Language::Python => {
            derive_python_import(file_path)
                .map(|module| format!("from {} import {}", module, fn_name))
        }
        Language::TypeScript | Language::Tsx => {
            let path = derive_node_import(file_path);
            Some(format!("import {{ {} }} from './{}'", fn_name, path))
        }
        Language::Go => {
            if let Some(root) = &ctx.project_root {
                let pkg = derive_go_package(root, file_path);
                if !pkg.is_empty() {
                    return Some(format!("// package {}", pkg));
                }
            }
            None
        }
        _ => None,
    }
}

fn format_rust_file(_fn_name: &str, tests: &[TestCase], import: &Option<String>) -> String {
    let import_stmt = import.as_deref().map(|i| format!("    {}\n", i)).unwrap_or_default();
    let mut out = format!("#[cfg(test)]\nmod contract_tests {{\n    use super::*;\n{}\n", import_stmt);
    for t in tests {
        out.push_str(&format!("    #[test]\n    fn {}() {{\n{}\n    }}\n\n", t.name, t.body));
    }
    out.push_str("}\n");
    out
}

fn format_python_file(_fn_name: &str, tests: &[TestCase], import: &Option<String>) -> String {
    let import_stmt = import.as_deref().map(|i| format!("{}\n", i)).unwrap_or_default();
    let mut out = format!("import pytest\n{}\n\n", import_stmt);
    for t in tests {
        out.push_str(&format!("def {}():\n{}\n\n\n", t.name, t.body));
    }
    out
}

fn format_ts_file(fn_name: &str, tests: &[TestCase], import: &Option<String>) -> String {
    let import_stmt = import.as_deref().map(|i| format!("{}\n\n", i)).unwrap_or_default();
    let mut out = format!("{import_stmt}describe('{fn_name} contracts', () => {{\n");
    for t in tests {
        out.push_str(&format!("  it('{}', () => {{\n{}\n  }});\n\n", t.name, t.body));
    }
    out.push_str("});\n");
    out
}

fn format_go_file(_fn_name: &str, tests: &[TestCase], import: &Option<String>) -> String {
    let pkg_comment = import.as_deref().map(|i| format!("{}\n\n", i)).unwrap_or_default();
    let mut out = format!("{}package main\n\nimport \"testing\"\n\n", pkg_comment);
    for t in tests {
        out.push_str(&format!("func {}(t *testing.T) {{\n{}\n}}\n\n", t.name, t.body));
    }
    out
}

fn format_java_file(fn_name: &str, tests: &[TestCase], import: &Option<String>) -> String {
    let class_name = format!("{}ContractTest", capitalize(fn_name));
    let extra_import = import.as_deref().map(|i| format!("{}\n", i)).unwrap_or_default();
    let mut out = format!(
        "import org.junit.jupiter.api.Test;\nimport static org.junit.jupiter.api.Assertions.*;\n{extra_import}\nclass {} {{\n\n",
        class_name
    );
    for t in tests {
        out.push_str(&format!(
            "    @Test\n    void {}() {{\n{}\n    }}\n\n",
            t.name, t.body
        ));
    }
    out.push_str("}\n");
    out
}

// ─── TestScenario IR (Phase 2a) ─────────────────────────────────────────────

/// Generate scenarios from contracts (IR path).
pub fn generate_contract_scenarios(contracts: &[AnnotatedContract]) -> Vec<TestScenario> {
    contracts
        .iter()
        .flat_map(|c| contract_to_scenarios(c))
        .collect()
}

fn contract_to_scenarios(contract: &AnnotatedContract) -> Vec<TestScenario> {
    let mut scenarios = Vec::new();
    let target = TargetInfo {
        kind: TargetKind::Function,
        name: contract.symbol_name.clone(),
        file_path: Some(contract.file_path.clone()),
        line: None,
    };

    for (i, pre) in contract.preconditions.iter().enumerate() {
        let (property, description) = precondition_description(&pre.condition);
        let scenario = TestScenario {
            name: format!(
                "contract-{}-pre-{}-{}",
                contract.symbol_name,
                precondition_kind_label(&pre.condition),
                i
            ),
            test_type: TestType::Contract,
            target: Some(target.clone()),
            steps: vec![ScenarioStep::FunctionCall {
                name: contract.symbol_name.clone(),
                args: vec![],
                expectation: Some(Expectation::PropertyCheck {
                    property: property.clone(),
                    description: Some(description),
                }),
            }],
            meta: Some(ScenarioMeta {
                generator: Some("contract_testgen".to_string()),
                confidence: Some(0.9),
                tags: vec!["contract".to_string()],
            }),
        };
        scenarios.push(scenario);
    }

    for (i, post) in contract.postconditions.iter().enumerate() {
        let (property, description) = postcondition_description(&post.condition);
        let scenario = TestScenario {
            name: format!(
                "contract-{}-post-{}-{}",
                contract.symbol_name,
                postcondition_kind_label(&post.condition),
                i
            ),
            test_type: TestType::Contract,
            target: Some(target.clone()),
            steps: vec![ScenarioStep::FunctionCall {
                name: contract.symbol_name.clone(),
                args: vec![],
                expectation: Some(Expectation::PropertyCheck {
                    property: property.clone(),
                    description: Some(description),
                }),
            }],
            meta: Some(ScenarioMeta {
                generator: Some("contract_testgen".to_string()),
                confidence: Some(0.9),
                tags: vec!["contract".to_string()],
            }),
        };
        scenarios.push(scenario);
    }

    scenarios
}

fn precondition_kind_label(p: &Precondition) -> String {
    match p {
        Precondition::ParamNonNull { .. } => "nonnull",
        Precondition::ParamNonEmpty { .. } => "nonempty",
        Precondition::ParamRange { .. } => "range",
        Precondition::ParamMaxLength { .. } => "maxlen",
        Precondition::ParamType { .. } => "type",
        Precondition::ParamSanitized { .. } => "sanitized",
        Precondition::RequiresAuth => "auth",
        Precondition::RequiresState { .. } => "state",
        Precondition::Custom { .. } => "custom",
        Precondition::Idempotent => "idempotent",
    }
    .to_string()
}

fn postcondition_kind_label(p: &Postcondition) -> String {
    match p {
        Postcondition::ReturnRange { .. } => "return_range",
        Postcondition::ReturnNonEmpty => "return_nonempty",
        Postcondition::ReturnNonNull => "return_nonnull",
        Postcondition::CalleeReturnsNonNull { .. } => "callee_nonnull",
        Postcondition::NeverPanics => "never_panics",
        Postcondition::AlwaysReturnsOk => "always_ok",
        Postcondition::ReturnType { .. } => "return_type",
        Postcondition::StatusCode { .. } => "status_code",
        Postcondition::ResponseContains { .. } => "response_contains",
        Postcondition::CompletesWithin { .. } => "completes_within",
        Postcondition::ThrowsWhen { .. } => "throws_when",
        Postcondition::TransitionsTo { .. } => "transitions_to",
        Postcondition::ResourceSafe => "resource_safe",
        Postcondition::RaceFree => "race_free",
    }
    .to_string()
}

fn precondition_description(p: &Precondition) -> (String, String) {
    match p {
        Precondition::ParamNonNull { param } => (
            format!("param {} must not be null", param),
            format!("ParamNonNull: {}", param),
        ),
        Precondition::ParamNonEmpty { param } => (
            format!("param {} must not be empty", param),
            format!("ParamNonEmpty: {}", param),
        ),
        Precondition::ParamRange { param, min, max } => (
            format!("param {} in [{}, {}]", param, min, max),
            format!("ParamRange: {} in [{}, {}]", param, min, max),
        ),
        Precondition::ParamMaxLength { param, max } => (
            format!("param {} length <= {}", param, max),
            format!("ParamMaxLength: {} <= {}", param, max),
        ),
        Precondition::ParamType { param, expected } => (
            format!("param {} has type {}", param, expected),
            format!("ParamType: {} {}", param, expected),
        ),
        Precondition::ParamSanitized {
            param,
            before_sink,
            ..
        } => (
            format!("param {} sanitized before {}", param, before_sink),
            format!("ParamSanitized: {} before {}", param, before_sink),
        ),
        Precondition::RequiresAuth => (
            "requires authentication".to_string(),
            "RequiresAuth".to_string(),
        ),
        Precondition::RequiresState { description } => (
            description.clone(),
            format!("RequiresState: {}", description),
        ),
        Precondition::Custom { description, .. } => (
            description.clone(),
            format!("Custom: {}", description),
        ),
        Precondition::Idempotent => (
            "idempotent".to_string(),
            "Idempotent".to_string(),
        ),
    }
}

fn postcondition_description(p: &Postcondition) -> (String, String) {
    match p {
        Postcondition::ReturnRange { min, max } => (
            format!("return in [{}, {}]", min, max),
            format!("ReturnRange [{}, {}]", min, max),
        ),
        Postcondition::ReturnNonEmpty => (
            "return is not empty".to_string(),
            "ReturnNonEmpty".to_string(),
        ),
        Postcondition::ReturnNonNull => (
            "return is not null".to_string(),
            "ReturnNonNull".to_string(),
        ),
        Postcondition::CalleeReturnsNonNull { callee } => (
            format!("callee {} returns non-null", callee),
            format!("CalleeReturnsNonNull: {}", callee),
        ),
        Postcondition::NeverPanics => (
            "does not panic".to_string(),
            "NeverPanics".to_string(),
        ),
        Postcondition::AlwaysReturnsOk => (
            "return Ok".to_string(),
            "AlwaysReturnsOk".to_string(),
        ),
        Postcondition::ReturnType { expected } => (
            format!("return type {}", expected),
            format!("ReturnType: {}", expected),
        ),
        Postcondition::StatusCode { code, .. } => (
            format!("status code {}", code),
            format!("StatusCode: {}", code),
        ),
        Postcondition::ResponseContains { field } => (
            format!("response contains {}", field),
            format!("ResponseContains: {}", field),
        ),
        Postcondition::CompletesWithin { max_ms } => (
            format!("completes within {}ms", max_ms),
            format!("CompletesWithin: {}ms", max_ms),
        ),
        Postcondition::ThrowsWhen { exception, condition } => (
            format!("throws {} when {}", exception, condition),
            format!("ThrowsWhen: {} {}", exception, condition),
        ),
        Postcondition::TransitionsTo { object, to_state } => (
            format!("{} transitions to {}", object, to_state),
            format!("TransitionsTo: {} -> {}", object, to_state),
        ),
        Postcondition::ResourceSafe => (
            "resource safe".to_string(),
            "ResourceSafe".to_string(),
        ),
        Postcondition::RaceFree => (
            "race free".to_string(),
            "RaceFree".to_string(),
        ),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn make_contract() -> AnnotatedContract {
        AnnotatedContract {
            symbol_hash: 1,
            symbol_name: "validate_age".into(),
            file_path: "src/user.rs".into(),
            preconditions: vec![
                AnnotatedPrecondition {
                    condition: Precondition::ParamRange {
                        param: "age".into(),
                        min: 0,
                        max: 150,
                    },
                    source: ContractSource::Merged {
                        sources: vec![
                            ContractSource::Cfg { line: 3 },
                            ContractSource::Trace { observations: 500 },
                        ],
                    },
                    confidence: ContractConfidence::Verified,
                },
                AnnotatedPrecondition {
                    condition: Precondition::ParamNonNull { param: "name".into() },
                    source: ContractSource::Cfg { line: 5 },
                    confidence: ContractConfidence::Medium,
                },
            ],
            postconditions: vec![
                AnnotatedPostcondition {
                    condition: Postcondition::NeverPanics,
                    source: ContractSource::Trace { observations: 500 },
                    confidence: ContractConfidence::High,
                },
            ],
            effects: vec![],
            trust_boundaries: vec![],
            status: ContractStatus::Proven {
                observations: 500,
                coverage: 0.95,
                verified_at_ms: 0,
            },
            source_hash: [0; 32],
        }
    }

    #[test]
    fn generates_rust_tests() {
        let contract = make_contract();
        let tests = generate_contract_tests(&[contract], Language::Rust);
        assert_eq!(tests.len(), 1);
        let test = &tests[0];
        assert_eq!(test.test_count, 3);
        assert!(test.content.contains("contract_validate_age_range_age"));
        assert!(test.content.contains("contract_validate_age_nonnull_name"));
        assert!(test.content.contains("contract_validate_age_never_panics"));
        assert!(test.content.contains("validate_age(0)"));
        assert!(test.content.contains("validate_age(150)"));
    }

    #[test]
    fn generates_python_tests() {
        let contract = make_contract();
        let tests = generate_contract_tests(&[contract], Language::Python);
        assert_eq!(tests.len(), 1);
        let test = &tests[0];
        assert_eq!(test.test_count, 3);
        assert!(test.content.contains("def test_validate_age_range_age"));
        assert!(test.content.contains("validate_age(0)"));
    }

    #[test]
    fn generates_ts_tests() {
        let contract = make_contract();
        let tests = generate_contract_tests(&[contract], Language::TypeScript);
        assert_eq!(tests.len(), 1);
        let test = &tests[0];
        assert!(test.content.contains("describe('validate_age contracts'"));
        assert!(test.content.contains("validate_age(0)"));
    }

    #[test]
    fn generates_go_tests() {
        let contract = make_contract();
        let tests = generate_contract_tests(&[contract], Language::Go);
        assert_eq!(tests.len(), 1);
        let test = &tests[0];
        assert!(test.content.contains("func TestContractValidate_ageRangeAge"));
    }

    #[test]
    fn generates_java_tests() {
        let contract = make_contract();
        let tests = generate_contract_tests(&[contract], Language::Java);
        assert_eq!(tests.len(), 1);
        let test = &tests[0];
        assert!(test.content.contains("class Validate_ageContractTest"));
    }

    #[test]
    fn empty_contract_no_tests() {
        let contract = AnnotatedContract {
            symbol_hash: 2,
            symbol_name: "noop".into(),
            file_path: "src/lib.rs".into(),
            preconditions: vec![],
            postconditions: vec![],
            effects: vec![],
            trust_boundaries: vec![],
            status: ContractStatus::Inferred,
            source_hash: [0; 32],
        };
        let tests = generate_contract_tests(&[contract], Language::Rust);
        assert!(tests.is_empty());
    }
}
