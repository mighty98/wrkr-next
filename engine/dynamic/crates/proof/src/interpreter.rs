//! Scenario Interpreter — compiles `TestScenario[]` into runnable test code for each language.
//!
//! This module is the universal code emitter. It takes abstract scenario descriptions
//! and emits framework-specific test code for Rust, Python, TypeScript, Go, and Java.

use crate::testgen::GeneratedTest;
use wrkr_parser::Language;
use std::collections::HashMap;

// ── Scenario types (aligned with scenario.rs when it exists) ──

/// Test classification for framework hints.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum TestType {
    Unit,
    Contract,
    EdgeCase,
    API,
    UI,
    Integration,
    Regression,
    Property,
    MutationKiller,
    Security,
    Accessibility,
    Visual,
    Performance,
    Smoke,
    Config,
}

/// A single step in a test scenario.
#[derive(Debug, Clone)]
pub enum ScenarioStep {
    /// Call a function with given arguments.
    Call {
        fn_name: String,
        args: Vec<ScenarioValue>,
    },
    /// HTTP request (GET, POST, etc.).
    HttpRequest {
        method: String,
        url: String,
        headers: Option<HashMap<String, String>>,
        body: Option<String>,
    },
    /// Browser automation action (emitted as Playwright TS).
    BrowserAction(BrowserActionKind),
    /// Assert a condition.
    Assert { expr: String },
    /// Wait for a duration or condition.
    Wait { ms: u64 },
    /// Database setup (insert, truncate, etc.).
    DbSetup { op: String, table: Option<String>, data: Option<String> },
}

#[derive(Debug, Clone)]
pub enum BrowserActionKind {
    Navigate { url: String },
    Click { selector: String },
    Fill { selector: String, value: String },
    Hover { selector: String },
    Screenshot { name: String },
    CheckA11y,
}

/// Value representation for scenario arguments and expectations.
#[derive(Debug, Clone)]
pub enum ScenarioValue {
    Integer(i64),
    Float(f64),
    Str(String),
    Bool(bool),
    Null,
    Array(Vec<ScenarioValue>),
    Object(HashMap<String, ScenarioValue>),
    /// Raw expression string for complex values.
    Expr(String),
}

/// Expected outcome of a scenario.
#[derive(Debug, Clone)]
pub enum Expectation {
    Returns(ScenarioValue),
    Throws(Option<String>),
    ReturnsOk,
    ReturnsErr,
    Property(String),
    DoesNotPanic,
    MatchesSnapshot,
}

/// A complete test scenario to be compiled.
#[derive(Debug, Clone)]
pub struct TestScenario {
    pub id: String,
    pub name: String,
    pub test_type: TestType,
    pub target_file: String,
    pub target_fn: String,
    pub target_module: Option<String>,
    pub steps: Vec<ScenarioStep>,
    pub expectation: Expectation,
    pub setup: Vec<ScenarioStep>,
    pub teardown: Vec<ScenarioStep>,
}

// ── Compile configuration ──

/// How to emit import paths.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub enum ImportStyle {
    #[default]
    Relative,
    Absolute,
    Alias,
}

/// Assertion style (from style fingerprint).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub enum AssertionStyle {
    #[default]
    Explicit,
    Expect,
    Should,
}

/// Configuration for the scenario compiler.
#[derive(Debug, Clone)]
pub struct CompileConfig {
    /// Override test framework (auto-detect from lang if None).
    pub test_framework: Option<String>,
    pub import_style: ImportStyle,
    pub assertion_style: AssertionStyle,
    pub output_dir: Option<String>,
}

impl Default for CompileConfig {
    fn default() -> Self {
        Self {
            test_framework: None,
            import_style: ImportStyle::Relative,
            assertion_style: AssertionStyle::Explicit,
            output_dir: None,
        }
    }
}

// ── Main compile entry point ──

/// Compile scenarios into runnable test code for the given language.
pub fn compile_scenarios(
    scenarios: &[TestScenario],
    lang: Language,
    config: &CompileConfig,
) -> Vec<GeneratedTest> {
    if scenarios.is_empty() {
        return vec![];
    }

    let by_file: HashMap<String, Vec<&TestScenario>> = scenarios
        .iter()
        .fold(HashMap::new(), |mut acc, s| {
            acc.entry(s.target_file.clone()).or_default().push(s);
            acc
        });

    let mut out = Vec::new();
    for (target_file, group) in by_file {
        let content = match lang {
            Language::Rust => emit_rust(&group, config),
            Language::Python => emit_python(&group, config),
            Language::TypeScript | Language::Tsx => emit_typescript(&group, config),
            Language::Go => emit_go(&group, config),
            Language::Java => emit_java(&group, config),
            _ => continue,
        };

        let test_path = output_path(&target_file, lang, config);
        out.push(GeneratedTest {
            file_path: test_path,
            content,
            lang,
            test_count: group.len(),
            covers_crashes: false,
        });
    }
    out
}

fn output_path(target_file: &str, lang: Language, config: &CompileConfig) -> String {
    let base = config
        .output_dir
        .as_deref()
        .unwrap_or(".");
    let stem = std::path::Path::new(target_file)
        .file_stem()
        .and_then(|s| s.to_str())
        .unwrap_or("test");
    let ext = match lang {
        Language::Rust => "rs",
        Language::Python => "py",
        Language::TypeScript | Language::Tsx => "ts",
        Language::Go => "go",
        Language::Java => "java",
        _ => "rs",
    };
    let suffix = match lang {
        Language::Rust => "_tests",
        Language::Python => "_test",
        Language::TypeScript | Language::Tsx => ".test",
        Language::Go => "_test",
        Language::Java => "Test",
        _ => "_tests",
    };
    format!("{}/{}{}.{}", base, stem, suffix, ext)
}

// ── ScenarioValue → literal conversion ──

fn value_to_rust(v: &ScenarioValue) -> String {
    match v {
        ScenarioValue::Integer(n) => n.to_string(),
        ScenarioValue::Float(f) => f.to_string(),
        ScenarioValue::Str(s) => format!("{:?}", s),
        ScenarioValue::Bool(b) => b.to_string(),
        ScenarioValue::Null => "None".to_string(),
        ScenarioValue::Array(arr) => {
            let inner: Vec<_> = arr.iter().map(value_to_rust).collect();
            format!("vec![{}]", inner.join(", "))
        }
        ScenarioValue::Object(map) => {
            let pairs: Vec<_> = map
                .iter()
                .map(|(k, v)| format!("{:?} => {}", k, value_to_rust(v)))
                .collect();
            format!("std::collections::HashMap::from([{}])", pairs.join(", "))
        }
        ScenarioValue::Expr(s) => s.clone(),
    }
}

fn value_to_python(v: &ScenarioValue) -> String {
    match v {
        ScenarioValue::Integer(n) => n.to_string(),
        ScenarioValue::Float(f) => f.to_string(),
        ScenarioValue::Str(s) => format!("'{}'", s.replace('\\', "\\\\").replace('\'', "\\'")),
        ScenarioValue::Bool(b) => if *b { "True" } else { "False" }.to_string(),
        ScenarioValue::Null => "None".to_string(),
        ScenarioValue::Array(arr) => {
            let inner: Vec<_> = arr.iter().map(value_to_python).collect();
            format!("[{}]", inner.join(", "))
        }
        ScenarioValue::Object(map) => {
            let pairs: Vec<_> = map
                .iter()
                .map(|(k, v)| format!("'{}': {}", k, value_to_python(v)))
                .collect();
            format!("{{{}}}", pairs.join(", "))
        }
        ScenarioValue::Expr(s) => s.clone(),
    }
}

fn value_to_typescript(v: &ScenarioValue) -> String {
    match v {
        ScenarioValue::Integer(n) => n.to_string(),
        ScenarioValue::Float(f) => f.to_string(),
        ScenarioValue::Str(s) => format!("'{}'", s.replace('\\', "\\\\").replace('\'', "\\'")),
        ScenarioValue::Bool(b) => b.to_string(),
        ScenarioValue::Null => "null".to_string(),
        ScenarioValue::Array(arr) => {
            let inner: Vec<_> = arr.iter().map(value_to_typescript).collect();
            format!("[{}]", inner.join(", "))
        }
        ScenarioValue::Object(map) => {
            let pairs: Vec<_> = map
                .iter()
                .map(|(k, v)| format!("'{}': {}", k, value_to_typescript(v)))
                .collect();
            format!("{{{}}}", pairs.join(", "))
        }
        ScenarioValue::Expr(s) => s.clone(),
    }
}

fn value_to_go(v: &ScenarioValue) -> String {
    match v {
        ScenarioValue::Integer(n) => n.to_string(),
        ScenarioValue::Float(f) => f.to_string(),
        ScenarioValue::Str(s) => format!("{:?}", s),
        ScenarioValue::Bool(b) => b.to_string(),
        ScenarioValue::Null => "nil".to_string(),
        ScenarioValue::Array(arr) => {
            let inner: Vec<_> = arr.iter().map(value_to_go).collect();
            format!("[]interface{{}}{{{}}}", inner.join(", "))
        }
        ScenarioValue::Object(_) => "map[string]interface{}{}".to_string(),
        ScenarioValue::Expr(s) => s.clone(),
    }
}

fn value_to_java(v: &ScenarioValue) -> String {
    match v {
        ScenarioValue::Integer(n) => n.to_string(),
        ScenarioValue::Float(f) => format!("{}f", f),
        ScenarioValue::Str(s) => format!("{:?}", s),
        ScenarioValue::Bool(b) => b.to_string(),
        ScenarioValue::Null => "null".to_string(),
        ScenarioValue::Array(arr) => {
            let inner: Vec<_> = arr.iter().map(value_to_java).collect();
            format!("List.of({})", inner.join(", "))
        }
        ScenarioValue::Object(_) => "Map.of()".to_string(),
        ScenarioValue::Expr(s) => s.clone(),
    }
}

// ── Expectation → assertion ──

fn expectation_to_rust(exp: &Expectation, result_var: &str) -> String {
    match exp {
        Expectation::Returns(v) => format!("assert_eq!({}, {});", result_var, value_to_rust(v)),
        Expectation::Throws(Some(msg)) => {
            format!("#[should_panic(expected = \"{}\")]", msg)
        }
        Expectation::Throws(None) => "#[should_panic]".to_string(),
        Expectation::ReturnsOk => format!("assert!({}.is_ok());", result_var),
        Expectation::ReturnsErr => format!("assert!({}.is_err());", result_var),
        Expectation::Property(prop) => format!("assert!({}.{});", result_var, prop),
        Expectation::DoesNotPanic => format!("std::panic::catch_unwind(|| {{ /* body */ }}).unwrap();"),
        Expectation::MatchesSnapshot => format!("// snapshot: {} (Rust: use insta or similar)", result_var),
    }
}

fn expectation_to_python(exp: &Expectation, result_var: &str) -> String {
    match exp {
        Expectation::Returns(v) => format!("assert {} == {}", result_var, value_to_python(v)),
        Expectation::Throws(Some(msg)) => format!("with pytest.raises(Exception, match=r'{}'):", msg),
        Expectation::Throws(None) => "with pytest.raises(Exception):".to_string(),
        Expectation::ReturnsOk => format!("assert {} is not None", result_var),
        Expectation::ReturnsErr => "with pytest.raises(Exception):".to_string(),
        Expectation::Property(prop) => format!("assert {}.{}", result_var, prop),
        Expectation::DoesNotPanic => "try:\n    pass\nexcept: raise".to_string(),
        Expectation::MatchesSnapshot => format!("# snapshot: {} (use pytest-snapshot)", result_var),
    }
}

fn expectation_to_typescript(exp: &Expectation, result_var: &str) -> String {
    match exp {
        Expectation::Returns(v) => format!("expect({}).toBe({});", result_var, value_to_typescript(v)),
        Expectation::Throws(Some(msg)) => format!("expect(() => {{}}).toThrow('{}');", msg),
        Expectation::Throws(None) => "expect(() => {}).toThrow();".to_string(),
        Expectation::ReturnsOk => format!("expect({}).toBeDefined();", result_var),
        Expectation::ReturnsErr => format!("expect({}).toBeInstanceOf(Error);", result_var),
        Expectation::Property(prop) => format!("expect({}.{}).toBeTruthy();", result_var, prop),
        Expectation::DoesNotPanic => "expect(() => {}).not.toThrow();".to_string(),
        Expectation::MatchesSnapshot => format!("expect({}).toMatchSnapshot();", result_var),
    }
}

fn expectation_to_go(exp: &Expectation, result_var: &str) -> String {
    match exp {
        Expectation::Returns(v) => format!("if got := {}; got != {} {{\n    t.Errorf(\"got %v, want %v\", got, {})\n}}", result_var, value_to_go(v), value_to_go(v)),
        Expectation::Throws(_) => "// expect panic: use recover()".to_string(),
        Expectation::ReturnsOk => format!("if {} == nil {{\n    t.Error(\"expected error\")\n}}", result_var),
        Expectation::ReturnsErr => format!("if {} != nil {{\n    t.Error(\"expected error, got nil\")\n}}", result_var),
        Expectation::Property(prop) => format!("if !{}.{} {{\n    t.Error(\"property failed\")\n}}", result_var, prop),
        Expectation::DoesNotPanic => "// does not panic: run normally".to_string(),
        Expectation::MatchesSnapshot => format!("// snapshot: {}", result_var),
    }
}

fn expectation_to_java(exp: &Expectation, result_var: &str) -> String {
    match exp {
        Expectation::Returns(v) => format!("assertEquals({}, {});", value_to_java(v), result_var),
        Expectation::Throws(Some(msg)) => format!("assertThrows(Exception.class, () -> {{}}, \"{}\");", msg),
        Expectation::Throws(None) => "assertThrows(Exception.class, () -> {});".to_string(),
        Expectation::ReturnsOk => format!("assertNotNull({});", result_var),
        Expectation::ReturnsErr => "assertThrows(Exception.class, () -> {});".to_string(),
        Expectation::Property(prop) => format!("assertTrue({}.{});", result_var, prop),
        Expectation::DoesNotPanic => "// does not panic".to_string(),
        Expectation::MatchesSnapshot => format!("// snapshot: {}", result_var),
    }
}

// ── Step emission helpers ──

fn emit_http_rust(method: &str, url: &str, _headers: Option<&HashMap<String, String>>, body: Option<&str>) -> String {
    let client = "let client = reqwest::blocking::Client::new();";
    let req = match method.to_uppercase().as_str() {
        "GET" => format!("let res = client.get({:?}).send()?;", url),
        "POST" => {
            let body_expr = body.map(|b| format!("{:?}", b)).unwrap_or_else(|| "\"\"".to_string());
            format!("let res = client.post({:?}).body({}).send()?;", url, body_expr)
        }
        "PUT" => {
            let body_expr = body.map(|b| format!("{:?}", b)).unwrap_or_else(|| "\"\"".to_string());
            format!("let res = client.put({:?}).body({}).send()?;", url, body_expr)
        }
        "DELETE" => format!("let res = client.delete({:?}).send()?;", url),
        _ => format!("let res = client.request(reqwest::Method::{:?}, {:?}).send()?;", method, url),
    };
    format!("{}\n    {}", client, req)
}

fn emit_http_python(method: &str, url: &str, _headers: Option<&HashMap<String, String>>, body: Option<&str>) -> String {
    match method.to_uppercase().as_str() {
        "GET" => format!("res = httpx.get({:?})", url),
        "POST" => format!("res = httpx.post({:?}, json={})", url, body.map(|b| format!("{:?}", b)).unwrap_or_else(|| "None".to_string())),
        _ => format!("res = httpx.request({:?}, {:?})", method, url),
    }
}

fn emit_http_typescript(method: &str, url: &str, _headers: Option<&HashMap<String, String>>, body: Option<&str>) -> String {
    let body_arg = body.map(|b| format!(", {{ body: {} }}", b)).unwrap_or_default();
    format!("const res = await fetch('{}', {{ method: '{}'{} }});", url, method.to_uppercase(), body_arg)
}

fn emit_http_go(method: &str, url: &str, _headers: Option<&HashMap<String, String>>, _body: Option<&str>) -> String {
    format!("req, _ := http.NewRequest({:?}, {:?}, nil)\n    res, _ := http.DefaultClient.Do(req)", method.to_uppercase(), url)
}

fn emit_http_java(method: &str, url: &str, _headers: Option<&HashMap<String, String>>, _body: Option<&str>) -> String {
    format!("var res = mockMvc.perform(MockMvcRequestBuilders.{}({:?}).contentType(MediaType.APPLICATION_JSON)).andReturn();", method.to_lowercase(), url)
}

fn emit_browser_playwright(act: &BrowserActionKind) -> String {
    match act {
        BrowserActionKind::Navigate { url } => format!("await page.goto('{}');", url),
        BrowserActionKind::Click { selector } => format!("await page.click('{}');", selector),
        BrowserActionKind::Fill { selector, value } => format!("await page.fill('{}', '{}');", selector, value),
        BrowserActionKind::Hover { selector } => format!("await page.hover('{}');", selector),
        BrowserActionKind::Screenshot { name } => format!("await page.screenshot({{ path: '{}' }});", name),
        BrowserActionKind::CheckA11y => "await expect(page).toPassA11y();".to_string(),
    }
}

// ── Per-language emitters ──

fn emit_rust(scenarios: &[&TestScenario], config: &CompileConfig) -> String {
    let _ = config;
    let mut lines = vec![
        "#[cfg(test)]".to_string(),
        "mod tests {".to_string(),
        "    use super::*;".to_string(),
        "".to_string(),
    ];

    let module = scenarios
        .first()
        .and_then(|s| s.target_module.as_ref())
        .map(|m| format!("    use {}::*;", m))
        .unwrap_or_default();
    if !module.is_empty() {
        lines.push(module);
        lines.push("".to_string());
    }

    for s in scenarios {
        let test_name = sanitize_test_name(&s.name);
        let mut body = Vec::new();

        for step in &s.setup {
            body.push(emit_step_rust(step));
        }
        for step in &s.steps {
            body.push(emit_step_rust(step));
        }
        for step in &s.teardown {
            body.push(emit_step_rust(step));
        }

        let (panic_attr, exp_line) = match &s.expectation {
            Expectation::Throws(Some(msg)) => (format!("#[should_panic(expected = \"{}\")]", msg), String::new()),
            Expectation::Throws(None) => ("#[should_panic]".to_string(), String::new()),
            exp => (String::new(), expectation_to_rust(exp, "result")),
        };

        if !panic_attr.is_empty() {
            lines.push(format!("    {}", panic_attr));
        }
        lines.push(format!("    #[test]"));
        lines.push(format!("    fn {}() {{", test_name));
        for line in body {
            for l in line.lines() {
                lines.push(format!("        {}", l));
            }
        }
        if !exp_line.is_empty() {
            lines.push(format!("        {}", exp_line));
        }
        lines.push("    }".to_string());
        lines.push("".to_string());
    }

    lines.push("}".to_string());
    lines.join("\n")
}

fn emit_step_rust(step: &ScenarioStep) -> String {
    match step {
        ScenarioStep::Call { fn_name, args } => {
            let args_str: Vec<_> = args.iter().map(value_to_rust).collect();
            format!("let result = {}({});", fn_name, args_str.join(", "))
        }
        ScenarioStep::HttpRequest { method, url, headers, body } => {
            emit_http_rust(method, url, headers.as_ref(), body.as_deref())
        }
        ScenarioStep::BrowserAction(act) => emit_browser_playwright(act),
        ScenarioStep::Assert { expr } => format!("assert!({});", expr),
        ScenarioStep::Wait { ms } => format!("std::thread::sleep(std::time::Duration::from_millis({}));", ms),
        ScenarioStep::DbSetup { op, .. } => format!("// db setup: {}", op),
    }
}

fn emit_python(scenarios: &[&TestScenario], config: &CompileConfig) -> String {
    let _ = config;
    let mut lines = vec![
        "import pytest".to_string(),
        "import httpx".to_string(),
        "".to_string(),
    ];

    let module = scenarios
        .first()
        .and_then(|s| s.target_module.as_ref())
        .map(|m| format!("from {} import *", m))
        .unwrap_or_else(|| "from . import *".to_string());
    lines.push(module);
    lines.push("".to_string());

    for s in scenarios {
        let test_name = sanitize_test_name(&s.name);
        let mut body = Vec::new();

        for step in &s.setup {
            body.push(emit_step_python(step));
        }
        for step in &s.steps {
            body.push(emit_step_python(step));
        }
        for step in &s.teardown {
            body.push(emit_step_python(step));
        }

        let exp_line = expectation_to_python(&s.expectation, "result");

        lines.push(format!("def test_{}():", test_name));
        for line in body {
            for l in line.lines() {
                lines.push(format!("    {}", l));
            }
        }
        lines.push(format!("    {}", exp_line));
        lines.push("".to_string());
    }

    lines.join("\n")
}

fn emit_step_python(step: &ScenarioStep) -> String {
    match step {
        ScenarioStep::Call { fn_name, args } => {
            let args_str: Vec<_> = args.iter().map(value_to_python).collect();
            format!("result = {}({})", fn_name, args_str.join(", "))
        }
        ScenarioStep::HttpRequest { method, url, headers, body } => {
            emit_http_python(method, url, headers.as_ref(), body.as_deref())
        }
        ScenarioStep::BrowserAction(act) => emit_browser_playwright(act),
        ScenarioStep::Assert { expr } => format!("assert {}", expr),
        ScenarioStep::Wait { ms } => format!("import time; time.sleep({} / 1000)", ms),
        ScenarioStep::DbSetup { op, .. } => format!("# db setup: {}", op),
    }
}

fn emit_typescript(scenarios: &[&TestScenario], config: &CompileConfig) -> String {
    let _ = config;
    let framework = config.test_framework.as_deref().unwrap_or("vitest");
    let mut lines = vec![
        format!("import {{ describe, it, expect }} from '{}';", framework),
        "".to_string(),
    ];

    let module = scenarios
        .first()
        .and_then(|s| s.target_module.as_ref())
        .map(|m| format!("import * as mod from '{}';", m))
        .unwrap_or_else(|| "import * as mod from '.';".to_string());
    lines.push(module);
    lines.push("".to_string());

    let suite_name = scenarios
        .first()
        .map(|s| s.target_fn.as_str())
        .unwrap_or("scenarios");
    lines.push(format!("describe('{}', () => {{", suite_name));

    for s in scenarios {
        let test_name = sanitize_test_name(&s.name);
        let mut body = Vec::new();

        for step in &s.setup {
            body.push(emit_step_typescript(step));
        }
        for step in &s.steps {
            body.push(emit_step_typescript(step));
        }
        for step in &s.teardown {
            body.push(emit_step_typescript(step));
        }

        let exp_line = expectation_to_typescript(&s.expectation, "result");

        lines.push(format!("  it('{}', async () => {{", test_name));
        for line in body {
            for l in line.lines() {
                lines.push(format!("    {}", l));
            }
        }
        lines.push(format!("    {}", exp_line));
        lines.push("  });".to_string());
        lines.push("".to_string());
    }

    lines.push("});".to_string());
    lines.join("\n")
}

fn emit_step_typescript(step: &ScenarioStep) -> String {
    match step {
        ScenarioStep::Call { fn_name, args } => {
            let args_str: Vec<_> = args.iter().map(value_to_typescript).collect();
            format!("const result = mod.{}({});", fn_name, args_str.join(", "))
        }
        ScenarioStep::HttpRequest { method, url, headers, body } => {
            emit_http_typescript(method, url, headers.as_ref(), body.as_deref())
        }
        ScenarioStep::BrowserAction(act) => emit_browser_playwright(act),
        ScenarioStep::Assert { expr } => format!("expect({}).toBeTruthy();", expr),
        ScenarioStep::Wait { ms } => format!("await new Promise(r => setTimeout(r, {}));", ms),
        ScenarioStep::DbSetup { op, .. } => format!("// db setup: {}", op),
    }
}

fn emit_go(scenarios: &[&TestScenario], config: &CompileConfig) -> String {
    let _ = config;
    let mut lines = vec![
        "package main".to_string(),
        "".to_string(),
        "import (".to_string(),
        "\t\"net/http\"".to_string(),
        "\t\"testing\"".to_string(),
        ")".to_string(),
        "".to_string(),
    ];

    for s in scenarios {
        let test_name = sanitize_test_name(&s.name);
        let mut body = Vec::new();

        for step in &s.setup {
            body.push(emit_step_go(step));
        }
        for step in &s.steps {
            body.push(emit_step_go(step));
        }
        for step in &s.teardown {
            body.push(emit_step_go(step));
        }

        let exp_line = expectation_to_go(&s.expectation, "result");

        lines.push(format!("func Test{}(t *testing.T) {{", pascal_case(&test_name)));
        for line in body {
            for l in line.lines() {
                lines.push(format!("\t{}", l));
            }
        }
        for l in exp_line.lines() {
            lines.push(format!("\t{}", l));
        }
        lines.push("}".to_string());
        lines.push("".to_string());
    }

    lines.join("\n")
}

fn emit_step_go(step: &ScenarioStep) -> String {
    match step {
        ScenarioStep::Call { fn_name, args } => {
            let args_str: Vec<_> = args.iter().map(value_to_go).collect();
            format!("result := {}({})", fn_name, args_str.join(", "))
        }
        ScenarioStep::HttpRequest { method, url, headers, body } => {
            emit_http_go(method, url, headers.as_ref(), body.as_deref())
        }
        ScenarioStep::BrowserAction(act) => emit_browser_playwright(act),
        ScenarioStep::Assert { expr } => format!("if !({}) {{ t.Error(\"assert failed\") }}", expr),
        ScenarioStep::Wait { ms } => format!("time.Sleep({} * time.Millisecond)", ms),
        ScenarioStep::DbSetup { op, .. } => format!("// db setup: {}", op),
    }
}

fn emit_java(scenarios: &[&TestScenario], config: &CompileConfig) -> String {
    let _ = config;
    let mut lines = vec![
        "import org.junit.jupiter.api.Test;".to_string(),
        "import static org.junit.jupiter.api.Assertions.*;".to_string(),
        "".to_string(),
    ];

    let class_name = scenarios
        .first()
        .map(|s| format!("{}Test", pascal_case(&s.target_fn)))
        .unwrap_or_else(|| "ScenarioTest".to_string());
    lines.push(format!("class {} {{", class_name));

    for s in scenarios {
        let test_name = sanitize_test_name(&s.name);
        let mut body = Vec::new();

        for step in &s.setup {
            body.push(emit_step_java(step));
        }
        for step in &s.steps {
            body.push(emit_step_java(step));
        }
        for step in &s.teardown {
            body.push(emit_step_java(step));
        }

        let exp_line = expectation_to_java(&s.expectation, "result");

        lines.push("    @Test".to_string());
        lines.push(format!("    void {}() {{", camel_case(&test_name)));
        for line in body {
            for l in line.lines() {
                lines.push(format!("        {}", l));
            }
        }
        lines.push(format!("        {}", exp_line));
        lines.push("    }".to_string());
        lines.push("".to_string());
    }

    lines.push("}".to_string());
    lines.join("\n")
}

fn emit_step_java(step: &ScenarioStep) -> String {
    match step {
        ScenarioStep::Call { fn_name, args } => {
            let args_str: Vec<_> = args.iter().map(value_to_java).collect();
            format!("var result = {}({});", fn_name, args_str.join(", "))
        }
        ScenarioStep::HttpRequest { method, url, headers, body } => {
            emit_http_java(method, url, headers.as_ref(), body.as_deref())
        }
        ScenarioStep::BrowserAction(act) => emit_browser_playwright(act),
        ScenarioStep::Assert { expr } => format!("assertTrue({});", expr),
        ScenarioStep::Wait { ms } => format!("Thread.sleep({});", ms),
        ScenarioStep::DbSetup { op, .. } => format!("// db setup: {}", op),
    }
}

fn sanitize_test_name(name: &str) -> String {
    name.chars()
        .map(|c| if c.is_alphanumeric() || c == '_' { c } else { '_' })
        .collect::<String>()
}

fn pascal_case(s: &str) -> String {
    s.split('_')
        .map(|w| {
            let mut c = w.chars();
            match c.next() {
                None => String::new(),
                Some(f) => f.to_uppercase().chain(c).collect(),
            }
        })
        .collect()
}

fn camel_case(s: &str) -> String {
    let p = pascal_case(s);
    let mut c = p.chars();
    match c.next() {
        None => String::new(),
        Some(f) => f.to_lowercase().chain(c).collect(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn unit_scenario() -> TestScenario {
        TestScenario {
            id: "1".to_string(),
            name: "add returns sum".to_string(),
            test_type: TestType::Unit,
            target_file: "src/calc.rs".to_string(),
            target_fn: "add".to_string(),
            target_module: Some("crate::calc".to_string()),
            steps: vec![ScenarioStep::Call {
                fn_name: "add".to_string(),
                args: vec![
                    ScenarioValue::Integer(2),
                    ScenarioValue::Integer(3),
                ],
            }],
            expectation: Expectation::Returns(ScenarioValue::Integer(5)),
            setup: vec![],
            teardown: vec![],
        }
    }

    #[test]
    fn compile_unit_scenario_to_rust() {
        let scenario = unit_scenario();
        let config = CompileConfig::default();
        let out = compile_scenarios(&[scenario], Language::Rust, &config);
        assert_eq!(out.len(), 1);
        assert!(out[0].content.contains("#[test]"));
        assert!(out[0].content.contains("fn add_returns_sum"));
        assert!(out[0].content.contains("assert_eq!(result, 5)"));
        assert!(out[0].content.contains("let result = add(2, 3)"));
    }

    #[test]
    fn compile_unit_scenario_to_python() {
        let scenario = unit_scenario();
        let config = CompileConfig::default();
        let out = compile_scenarios(&[scenario], Language::Python, &config);
        assert_eq!(out.len(), 1);
        assert!(out[0].content.contains("def test_add_returns_sum"));
        assert!(out[0].content.contains("assert result == 5"));
        assert!(out[0].content.contains("result = add(2, 3)"));
    }

    #[test]
    fn value_to_python_bool() {
        assert_eq!(value_to_python(&ScenarioValue::Bool(true)), "True");
        assert_eq!(value_to_python(&ScenarioValue::Bool(false)), "False");
    }

    #[test]
    fn value_to_rust_null() {
        assert_eq!(value_to_rust(&ScenarioValue::Null), "None");
    }

    #[test]
    fn value_to_go_null() {
        assert_eq!(value_to_go(&ScenarioValue::Null), "nil");
    }

    #[test]
    fn value_to_java_array() {
        let v = ScenarioValue::Array(vec![
            ScenarioValue::Integer(1),
            ScenarioValue::Integer(2),
        ]);
        assert_eq!(value_to_java(&v), "List.of(1, 2)");
    }
}
