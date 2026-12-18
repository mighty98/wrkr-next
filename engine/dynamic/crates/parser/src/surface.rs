//! Surface extraction via AST node walking.
//!
//! Uses the parsed tree-sitter tree to detect and promote symbols to
//! Component, Route, or ConfigEntry based on actual AST structure —
//! not string matching.

use std::collections::HashMap;
use wrkr_core::symbol::{
    Annotation, ComponentMeta, ConfigMeta, Kind, PropInfo, RouteMeta, RouteParam, Symbol, TestMeta,
};
use crate::lang::Language;
use tree_sitter::{Node, Tree};

/// Per-file context derived from AST imports. Used for framework detection
/// instead of hardcoded string matching.
#[derive(Debug, Default, Clone)]
pub struct FileContext {
    pub framework: Option<String>,
    /// Map of imported module path → imported symbol names.
    pub imports: HashMap<String, Vec<String>>,
}

/// Analyze the file's AST to build import map and infer framework.
pub fn analyze_file_context(tree: &Tree, source: &str, lang: Language) -> FileContext {
    let root = tree.root_node();
    let imports = collect_imports_from_tree(&root, source, lang);
    let framework = detect_framework_from_imports(&imports, lang);
    FileContext {
        framework,
        imports,
    }
}

/// Collect all import/require/use statements into a map: module → imported names.
fn collect_imports_from_tree(
    root: &Node,
    source: &str,
    lang: Language,
) -> HashMap<String, Vec<String>> {
    let mut imports: HashMap<String, Vec<String>> = HashMap::new();
    let mut cursor = root.walk();

    fn walk_imports(
        cursor: &mut tree_sitter::TreeCursor,
        source: &str,
        lang: Language,
        imports: &mut HashMap<String, Vec<String>>,
    ) {
        loop {
            let node = cursor.node();
            let kind = node.kind();

            match lang {
                Language::TypeScript | Language::Tsx => {
                    if kind == "import_statement" || kind == "import_declaration" {
                        if let Some((module, names)) = extract_ts_import(&node, source) {
                            imports.entry(module).or_default().extend(names);
                        }
                    }
                    if kind == "call_expression" {
                        if let Some((module, names)) = extract_ts_require(&node, source) {
                            imports.entry(module).or_default().extend(names);
                        }
                    }
                }
                Language::Python => {
                    if kind == "import_from_statement" || kind == "import_statement" {
                        if let Some((module, names)) = extract_python_import(&node, source) {
                            imports.entry(module).or_default().extend(names);
                        }
                    }
                }
                Language::Rust => {
                    if kind == "use_declaration" {
                        if let Some((module, names)) = extract_rust_import(&node, source) {
                            imports.entry(module).or_default().extend(names);
                        }
                    }
                }
                Language::Go => {
                    if kind == "import_spec" {
                        if let Some((module, names)) = extract_go_import(&node, source) {
                            imports.entry(module).or_default().extend(names);
                        }
                    }
                }
                Language::Java => {
                    if kind == "import_declaration" {
                        if let Some((module, names)) = extract_java_import(&node, source) {
                            imports.entry(module).or_default().extend(names);
                        }
                    }
                }
                _ => {}
            }

            if cursor.goto_first_child() {
                walk_imports(cursor, source, lang, imports);
                cursor.goto_parent();
            }
            if !cursor.goto_next_sibling() {
                break;
            }
        }
    }
    walk_imports(&mut cursor, source, lang, &mut imports);
    imports
}

fn extract_ts_import(node: &Node, source: &str) -> Option<(String, Vec<String>)> {
    let module = node.child_by_field_name("source").map(|s| {
        let raw = &source[s.byte_range()];
        raw.trim_matches(|c: char| c == '"' || c == '\'' || c == '`').to_string()
    })?;
    if module.is_empty() {
        return None;
    }
    let mut names = Vec::new();
    for i in 0..node.child_count() as u32 {
        if let Some(child) = node.child(i) {
            if child.kind() == "import_clause" {
                extract_ts_import_clause(&child, source, &mut names);
                break;
            }
        }
    }
    if names.is_empty() {
        names.push("*".to_string());
    }
    Some((module, names))
}

fn extract_ts_import_clause(node: &Node, source: &str, names: &mut Vec<String>) {
    for i in 0..node.child_count() as u32 {
        if let Some(child) = node.child(i) {
            match child.kind() {
                "identifier" | "type_identifier" => {
                    let name = &source[child.byte_range()];
                    if name != "type" && name != "import" {
                        names.push(name.to_string());
                    }
                }
                "import_specifier" => {
                    if let Some(nn) = child.child_by_field_name("name").or_else(|| child.child(1)) {
                        let name = &source[nn.byte_range()];
                        if name != "type" {
                            names.push(name.to_string());
                        }
                    }
                }
                "named_imports" => {
                    for j in 0..child.child_count() as u32 {
                        if let Some(spec) = child.child(j) {
                            if spec.kind() == "import_specifier" {
                                if let Some(nn) =
                                    spec.child_by_field_name("name").or_else(|| spec.child(1))
                                {
                                    let name = &source[nn.byte_range()];
                                    if name != "type" {
                                        names.push(name.to_string());
                                    }
                                }
                            }
                        }
                    }
                }
                _ => {}
            }
        }
    }
}

fn extract_ts_require(node: &Node, source: &str) -> Option<(String, Vec<String>)> {
    let func = node.child_by_field_name("function").or_else(|| node.child(0))?;
    let func_text = &source[func.byte_range()];
    if func_text != "require" && !func_text.ends_with(".require") {
        return None;
    }
    let module = extract_first_string_literal(node, source)?;
    Some((module, vec!["*".to_string()]))
}

fn extract_python_import(node: &Node, source: &str) -> Option<(String, Vec<String>)> {
    if node.kind() == "import_from_statement" {
        let mut module = String::new();
        let mut names = Vec::new();
        for i in 0..node.child_count() as u32 {
            if let Some(child) = node.child(i) {
                match child.kind() {
                    "dotted_name" => {
                        let text = &source[child.byte_range()];
                        if module.is_empty() && text != "import" {
                            module = text.to_string();
                        }
                    }
                    "aliased_import" => {
                        for j in 0..child.child_count() as u32 {
                            if let Some(gc) = child.child(j) {
                                if gc.kind() == "identifier" {
                                    names.push(source[gc.byte_range()].to_string());
                                }
                            }
                        }
                    }
                    "identifier" => {
                        let text = &source[child.byte_range()];
                        if text != "from" && text != "import" && text != "as" && !module.is_empty() {
                            names.push(text.to_string());
                        }
                    }
                    _ => {}
                }
            }
        }
        if module.is_empty() {
            return None;
        }
        if names.is_empty() {
            names.push("*".to_string());
        }
        return Some((module, names));
    }
    if node.kind() == "import_statement" {
        let mut module = String::new();
        let mut names = Vec::new();
        for i in 0..node.child_count() as u32 {
            if let Some(child) = node.child(i) {
                if child.kind() == "dotted_name" || child.kind() == "aliased_import" {
                    let text = &source[child.byte_range()];
                    if let Some(first) = text.split('.').next() {
                        module = first.to_string();
                    }
                    if let Some(last) = text.rsplit('.').next() {
                        names.push(last.to_string());
                    }
                }
            }
        }
        if !module.is_empty() {
            return Some((module, names));
        }
    }
    None
}

fn extract_rust_import(node: &Node, source: &str) -> Option<(String, Vec<String>)> {
    let text = &source[node.byte_range()];
    let stripped = text.strip_prefix("use ").unwrap_or(text).trim_end_matches(';').trim();
    if stripped.is_empty() {
        return None;
    }
    let path: Vec<&str> = stripped.split("::").collect();
    let module = path[..path.len().saturating_sub(1)].join("::");
    let last = path.last().copied().unwrap_or_default();
    let names = vec![last.to_string()];
    let module = if module.is_empty() {
        last.to_string()
    } else {
        module
    };
    Some((module, names))
}

fn extract_go_import(node: &Node, source: &str) -> Option<(String, Vec<String>)> {
    let text = &source[node.byte_range()];
    let path = text.trim_matches(|c: char| c == '"' || c == ' ').trim();
    if path.is_empty() {
        return None;
    }
    let name = path.rsplit('/').next().unwrap_or(path);
    Some((path.to_string(), vec![name.to_string()]))
}

fn extract_java_import(node: &Node, source: &str) -> Option<(String, Vec<String>)> {
    let text = &source[node.byte_range()];
    let cleaned = text.trim_start_matches("import ").trim_end_matches(';').trim();
    if cleaned.is_empty() || cleaned == "*" {
        return None;
    }
    let module = cleaned.trim_end_matches('.');
    let last = cleaned.rsplit('.').next().unwrap_or(cleaned);
    let names = if cleaned.ends_with(".*") {
        vec!["*".to_string()]
    } else {
        vec![last.to_string()]
    };
    Some((module.to_string(), names))
}

/// Classify framework from import map. Import source is the ground truth.
fn detect_framework_from_imports(
    imports: &HashMap<String, Vec<String>>,
    lang: Language,
) -> Option<String> {
    for (module, _) in imports {
        let m = module.as_str();
        if m.starts_with('.') || m.starts_with('/') {
            continue;
        }
        let base = m.split('/').next().unwrap_or(m);
        let top = base.split('.').next().unwrap_or(base);

        match lang {
            Language::TypeScript | Language::Tsx => {
                if top == "react" || top == "react-dom" {
                    return Some("react".into());
                }
                if top == "vue" {
                    return Some("vue".into());
                }
                if top == "svelte" {
                    return Some("svelte".into());
                }
                if top == "solid-js" {
                    return Some("solid-js".into());
                }
                if base.starts_with("@angular") {
                    return Some("angular".into());
                }
                if top == "express" {
                    return Some("express".into());
                }
                if top == "fastify" {
                    return Some("fastify".into());
                }
                if top == "koa" {
                    return Some("koa".into());
                }
                if base.starts_with("@nestjs") {
                    return Some("nestjs".into());
                }
            }
            Language::Python => {
                if top == "flask" {
                    return Some("flask".into());
                }
                if top == "fastapi" {
                    return Some("fastapi".into());
                }
                if top == "django" {
                    return Some("django".into());
                }
            }
            Language::Rust => {
                if base == "actix_web" || base == "axum" {
                    return Some("actix-axum".into());
                }
            }
            Language::Go => {
                if base.contains("gin") || base.contains("echo") {
                    return Some("gin-echo".into());
                }
            }
            Language::Java => {
                if base.contains("spring") {
                    return Some("spring".into());
                }
            }
            _ => {}
        }
    }
    None
}

/// Enrich extracted symbols using AST analysis.
/// Requires the parsed tree for real node walking.
pub fn enrich_symbols_ast(
    symbols: &mut Vec<Symbol>,
    source: &str,
    lang: Language,
    file_path: &str,
    tree: &Tree,
) {
    let root = tree.root_node();
    let ctx = analyze_file_context(tree, source, lang);

    let is_test_file = is_test_file_path(file_path);

    for sym in symbols.iter_mut() {
        let node = find_node_at_line(&root, sym.start as usize);
        let node_ref = node.as_ref();

        if try_promote_test_ast(sym, source, lang, node_ref, file_path, is_test_file) {
            continue;
        }
        if try_promote_component_ast(sym, source, lang, node_ref, &ctx) {
            continue;
        }
        if try_promote_route_ast(sym, source, lang, node_ref, file_path, &ctx) {
            continue;
        }
        try_promote_config_ast(sym, source, lang, node_ref, file_path);
    }
}

/// Legacy entry point for backward compat — delegates to AST version when tree available.
pub fn enrich_symbols(symbols: &mut Vec<Symbol>, _source: &str, _lang: Language, _file_path: &str) {
    // No-op without tree. Real enrichment happens via enrich_symbols_ast.
    let _ = symbols;
}

/// Find the AST node that starts at or near the given line (0-indexed).
fn find_node_at_line<'a>(root: &'a Node<'a>, line: usize) -> Option<Node<'a>> {
    let target = if line > 0 { line - 1 } else { 0 };
    let mut cursor = root.walk();

    fn walk_to_line<'b>(cursor: &mut tree_sitter::TreeCursor<'b>, target: usize) -> Option<Node<'b>> {
        loop {
            let node = cursor.node();
            if node.start_position().row == target && node.child_count() > 0 {
                // Check if this is a definition node
                let kind = node.kind();
                if is_definition_kind(kind) {
                    return Some(node);
                }
            }
            if cursor.goto_first_child() {
                if let Some(found) = walk_to_line(cursor, target) {
                    return Some(found);
                }
                cursor.goto_parent();
            }
            if !cursor.goto_next_sibling() {
                return None;
            }
        }
    }

    walk_to_line(&mut cursor, target)
}

fn is_definition_kind(kind: &str) -> bool {
    matches!(kind,
        "function_declaration" | "function_definition" | "function_item" |
        "method_definition" | "method_declaration" | "method" |
        "class_declaration" | "class_definition" | "class_specifier" |
        "lexical_declaration" | "variable_declaration" |
        "export_statement" | "decorated_definition" |
        "struct_item" | "enum_item" | "trait_item" | "impl_item" |
        "type_alias_declaration" | "type_item"
    )
}

// ─── Test Detection (AST-based) ─────────────────────────────────────────────

/// Quick path-based check for test files. Mirrors test_coherence::is_test_file_pub
/// but lives in the parser to avoid a cross-crate dependency.
fn is_test_file_path(path: &str) -> bool {
    let lower = path.to_lowercase();
    lower.contains("test") || lower.contains("spec") || lower.contains("__tests__")
        || lower.ends_with("_test.go") || lower.ends_with("_test.rs")
        || lower.ends_with(".test.ts") || lower.ends_with(".test.tsx")
        || lower.ends_with(".test.js") || lower.ends_with(".test.jsx")
        || lower.ends_with(".spec.ts") || lower.ends_with(".spec.js")
        || lower.starts_with("test_") || lower.contains("/tests/")
}

/// Promote a symbol to `Kind::Test` if AST analysis confirms it's a test function.
/// Multi-language: Rust (#[test], #[tokio::test]), Python (def test_*, pytest markers),
/// TS/JS (it/test/describe blocks), Go (func Test*), Java (@Test, @ParameterizedTest).
fn try_promote_test_ast(
    sym: &mut Symbol,
    source: &str,
    lang: Language,
    node: Option<&Node>,
    file_path: &str,
    is_test_file: bool,
) -> bool {
    if !matches!(sym.kind, Kind::Function | Kind::Method) {
        return false;
    }

    let (is_test, framework, subject) = match lang {
        Language::Rust => detect_rust_test(sym, source, node),
        Language::Python => detect_python_test(sym, source, node, is_test_file),
        Language::TypeScript | Language::Tsx => detect_js_test(sym, source, node, is_test_file),
        Language::Go => detect_go_test(sym, source, node, file_path),
        Language::Java => detect_java_test(sym, source, node),
        _ => (false, String::new(), None),
    };

    if !is_test {
        return false;
    }

    sym.kind = Kind::Test;
    sym.annotations.push(Annotation::TestMeta(TestMeta {
        framework,
        subject_name: subject,
    }));
    true
}

fn detect_rust_test(sym: &Symbol, source: &str, node: Option<&Node>) -> (bool, String, Option<String>) {
    let sym_source = sym.source();

    let has_test_attr = if let Some(n) = node {
        let mut cursor = n.walk();
        walk_descendants(&mut cursor, &mut |child| {
            if child.kind() == "attribute_item" || child.kind() == "attribute" {
                let text = &source[child.byte_range()];
                return text.contains("#[test]")
                    || text.contains("#[tokio::test]")
                    || text.contains("#[async_std::test]")
                    || text.contains("#[rstest");
            }
            false
        })
    } else {
        sym_source.contains("#[test]") || sym_source.contains("#[tokio::test]")
    };

    if !has_test_attr {
        return (false, String::new(), None);
    }

    let subject = infer_subject_from_test_name(&sym.name);
    let framework = if sym_source.contains("tokio::test") {
        "tokio-test"
    } else if sym_source.contains("rstest") {
        "rstest"
    } else {
        "rust-builtin"
    };

    (true, framework.into(), subject)
}

fn detect_python_test(sym: &Symbol, _source: &str, node: Option<&Node>, is_test_file: bool) -> (bool, String, Option<String>) {
    let name = &sym.name;

    let is_test_func = name.starts_with("test_") || name.starts_with("test");
    let has_pytest_marker = if let Some(n) = node {
        let sym_text = &_source[n.byte_range().start.saturating_sub(200)..n.byte_range().end.min(_source.len())];
        sym_text.contains("@pytest.mark") || sym_text.contains("@pytest.fixture")
    } else {
        false
    };

    if !is_test_func && !has_pytest_marker && !is_test_file {
        return (false, String::new(), None);
    }

    if !is_test_func && !has_pytest_marker {
        return (false, String::new(), None);
    }

    let framework = if has_pytest_marker { "pytest" } else { "unittest" };
    let subject = if name.starts_with("test_") {
        Some(name.strip_prefix("test_").unwrap_or(name).to_string())
    } else {
        infer_subject_from_test_name(name)
    };

    (true, framework.into(), subject)
}

fn detect_js_test(sym: &Symbol, source: &str, node: Option<&Node>, is_test_file: bool) -> (bool, String, Option<String>) {
    if !is_test_file {
        return (false, String::new(), None);
    }

    let is_test_call = if let Some(n) = node {
        has_call_to(n, source, &["it", "test", "describe", "it.each", "test.each", "it.only", "test.only"])
    } else {
        false
    };

    let sym_source = sym.source();
    let is_test_pattern = is_test_call
        || sym.name.starts_with("test")
        || sym.name.contains("Test")
        || sym_source.contains("expect(")
        || sym_source.contains("assert");

    if !is_test_pattern {
        return (false, String::new(), None);
    }

    let framework = if sym_source.contains("vi.") || sym_source.contains("vitest") {
        "vitest"
    } else if sym_source.contains("jest") || sym_source.contains("expect(") {
        "jest"
    } else if sym_source.contains("mocha") || sym_source.contains("chai") {
        "mocha"
    } else {
        "jest"
    };

    let subject = infer_subject_from_test_name(&sym.name);
    (true, framework.into(), subject)
}

fn detect_go_test(sym: &Symbol, _source: &str, _node: Option<&Node>, file_path: &str) -> (bool, String, Option<String>) {
    if !file_path.ends_with("_test.go") {
        return (false, String::new(), None);
    }

    let name = &sym.name;
    if !name.starts_with("Test") && !name.starts_with("Benchmark") && !name.starts_with("Fuzz") {
        return (false, String::new(), None);
    }

    let subject = name.strip_prefix("Test")
        .or_else(|| name.strip_prefix("Benchmark"))
        .or_else(|| name.strip_prefix("Fuzz"))
        .and_then(|s| if s.is_empty() { None } else { Some(s.to_string()) });

    let kind = if name.starts_with("Benchmark") {
        "go-benchmark"
    } else if name.starts_with("Fuzz") {
        "go-fuzz"
    } else {
        "go-testing"
    };

    (true, kind.into(), subject)
}

fn detect_java_test(sym: &Symbol, source: &str, node: Option<&Node>) -> (bool, String, Option<String>) {
    let has_test_annotation = if let Some(n) = node {
        let mut cursor = n.walk();
        walk_descendants(&mut cursor, &mut |child| {
            if child.kind() == "marker_annotation" || child.kind() == "annotation" {
                let text = &source[child.byte_range()];
                return text.contains("@Test")
                    || text.contains("@ParameterizedTest")
                    || text.contains("@RepeatedTest");
            }
            false
        })
    } else {
        let sym_source = sym.source();
        sym_source.contains("@Test") || sym_source.contains("@ParameterizedTest")
    };

    if !has_test_annotation {
        return (false, String::new(), None);
    }

    let sym_source = sym.source();
    let framework = if sym_source.contains("@ParameterizedTest") || sym_source.contains("org.junit.jupiter") {
        "junit5"
    } else {
        "junit"
    };

    let subject = infer_subject_from_test_name(&sym.name);
    (true, framework.into(), subject)
}

/// Infer the subject function name from a test function name.
/// "test_authenticate" → "authenticate", "testLogin" → "login",
/// "should_validate_email" → "validate_email"
fn infer_subject_from_test_name(test_name: &str) -> Option<String> {
    let stripped = test_name
        .strip_prefix("test_")
        .or_else(|| test_name.strip_prefix("Test"))
        .or_else(|| test_name.strip_prefix("test"))
        .or_else(|| test_name.strip_prefix("should_"))
        .or_else(|| test_name.strip_prefix("it_"));

    stripped.and_then(|s| {
        let s = s.trim_start_matches('_');
        if s.is_empty() { None } else { Some(s.to_string()) }
    })
}

// ─── Component Detection (AST-based) ────────────────────────────────────────

fn try_promote_component_ast(
    sym: &mut Symbol,
    source: &str,
    lang: Language,
    node: Option<&Node>,
    ctx: &FileContext,
) -> bool {
    if !matches!(lang, Language::TypeScript | Language::Tsx) {
        return false;
    }
    if !matches!(sym.kind, Kind::Function | Kind::Variable | Kind::Class) {
        return false;
    }
    // Components must start with uppercase
    if sym.name.is_empty() || !sym.name.chars().next().unwrap_or('a').is_uppercase() {
        return false;
    }

    // Strategy 1: AST — look for jsx_element / jsx_self_closing_element in descendants
    let has_jsx = if let Some(n) = node {
        has_descendant_kind(n, &["jsx_element", "jsx_self_closing_element", "jsx_fragment"])
    } else {
        false
    };

    // Strategy 2: createElement / h() calls (for non-JSX components)
    let has_create_element = if let Some(n) = node {
        has_call_to(n, source, &["createElement", "React.createElement", "h"])
    } else {
        false
    };

    // Strategy 3: Class extends Component/PureComponent
    let is_react_class = if let Some(n) = node {
        has_class_heritage(n, source, &["Component", "PureComponent", "React.Component", "React.PureComponent"])
    } else {
        false
    };

    // Strategy 4: forwardRef / memo wrapper
    let is_wrapper = if let Some(n) = node {
        has_call_to(n, source, &["forwardRef", "memo", "React.forwardRef", "React.memo"])
    } else {
        false
    };

    if !has_jsx && !has_create_element && !is_react_class && !is_wrapper {
        return false;
    }

    // Extract props from AST parameters
    let props = if let Some(n) = node {
        extract_props_from_ast(n, source)
    } else {
        vec![]
    };

    // Detect forms via AST (jsx_element with tag "form" or "Form")
    let has_forms = if let Some(n) = node {
        has_jsx_tag(n, source, &["form", "Form"])
    } else {
        false
    };

    // Detect navigation via AST
    let has_navigation = if let Some(n) = node {
        has_jsx_tag(n, source, &["a", "Link", "NavLink"]) ||
        has_call_to(n, source, &["useNavigate", "useRouter", "useHistory"])
    } else {
        false
    };

    // Count interactive elements via AST
    let interactive_count = if let Some(n) = node {
        count_jsx_tags(n, source, &["button", "input", "select", "textarea", "a", "Button", "Input", "Select"])
    } else {
        0
    };

    // Framework from imports (ground truth) — fallback to react for JSX when unknown
    let framework = ctx
        .framework
        .clone()
        .or_else(|| {
            if is_react_class {
                Some("react".into())
            } else if has_jsx || has_create_element || is_wrapper {
                Some("react".into())
            } else {
                None
            }
        })
        .unwrap_or_else(|| "react".into());

    sym.kind = Kind::Component;
    sym.annotations.push(Annotation::ComponentMeta(ComponentMeta {
        props,
        has_forms,
        has_navigation,
        interactive_element_count: interactive_count,
        framework,
    }));
    true
}

/// Check if any descendant node has one of the given kinds.
fn has_descendant_kind(node: &Node, kinds: &[&str]) -> bool {
    let mut cursor = node.walk();
    walk_descendants(&mut cursor, &mut |n| kinds.contains(&n.kind()))
}

/// Check if any descendant is a call_expression calling one of the given names.
fn has_call_to(node: &Node, source: &str, names: &[&str]) -> bool {
    let mut cursor = node.walk();
    walk_descendants(&mut cursor, &mut |n| {
        if n.kind() != "call_expression" {
            return false;
        }
        if let Some(callee) = n.child(0) {
            let callee_text = &source[callee.byte_range()];
            names.iter().any(|name| callee_text == *name)
        } else {
            false
        }
    })
}

/// Check if a class node extends one of the given base classes.
fn has_class_heritage(node: &Node, source: &str, bases: &[&str]) -> bool {
    let mut cursor = node.walk();
    walk_descendants(&mut cursor, &mut |n| {
        if n.kind() != "class_heritage" && n.kind() != "extends_clause" {
            return false;
        }
        let text = &source[n.byte_range()];
        bases.iter().any(|b| text.contains(b))
    })
}

/// Check if any JSX element has a tag matching one of the given names.
fn has_jsx_tag(node: &Node, source: &str, tags: &[&str]) -> bool {
    let mut cursor = node.walk();
    walk_descendants(&mut cursor, &mut |n| {
        if n.kind() != "jsx_opening_element" && n.kind() != "jsx_self_closing_element" {
            return false;
        }
        if let Some(name_node) = n.child_by_field_name("name").or_else(|| n.child(1)) {
            let tag = &source[name_node.byte_range()];
            tags.contains(&tag)
        } else {
            false
        }
    })
}

/// Count JSX elements matching given tag names.
fn count_jsx_tags(node: &Node, source: &str, tags: &[&str]) -> u16 {
    let mut count: u16 = 0;
    let mut cursor = node.walk();
    walk_descendants(&mut cursor, &mut |n| {
        if n.kind() != "jsx_opening_element" && n.kind() != "jsx_self_closing_element" {
            return false;
        }
        if let Some(name_node) = n.child_by_field_name("name").or_else(|| n.child(1)) {
            let tag = &source[name_node.byte_range()];
            if tags.contains(&tag) {
                count += 1;
            }
        }
        false
    });
    count
}

/// Extract props from function parameters using AST.
/// Handles: function Foo({ a, b, c }: Props), function Foo(props: Props)
fn extract_props_from_ast(node: &Node, source: &str) -> Vec<PropInfo> {
    let mut props = Vec::new();
    let mut cursor = node.walk();

    walk_descendants(&mut cursor, &mut |n| {
        // Object destructuring pattern in parameters: ({ a, b, c })
        if n.kind() == "object_pattern" {
            // Check parent chain to ensure this is a parameter
            if let Some(parent) = n.parent() {
                let is_param = parent.kind() == "formal_parameters"
                    || parent.kind() == "required_parameter"
                    || parent.kind() == "optional_parameter";
                if is_param || parent.parent().map_or(false, |gp| gp.kind() == "formal_parameters") {
                    for i in 0..n.named_child_count() as u32 {
                        if let Some(child) = n.named_child(i) {
                            match child.kind() {
                                "shorthand_property_identifier_pattern" | "shorthand_property_identifier" => {
                                    let name = &source[child.byte_range()];
                                    props.push(PropInfo {
                                        name: name.to_string(),
                                        prop_type: "any".into(),
                                        required: true,
                                    });
                                }
                                "pair_pattern" => {
                                    // { key: value } — the value is the local binding
                                    if let Some(key) = child.child_by_field_name("key") {
                                        let name = &source[key.byte_range()];
                                        props.push(PropInfo {
                                            name: name.to_string(),
                                            prop_type: "any".into(),
                                            required: true,
                                        });
                                    }
                                }
                                "rest_pattern" => {
                                    if let Some(id) = child.named_child(0) {
                                        let name = &source[id.byte_range()];
                                        props.push(PropInfo {
                                            name: format!("...{}", name),
                                            prop_type: "any".into(),
                                            required: false,
                                        });
                                    }
                                }
                                _ => {}
                            }
                        }
                    }
                }
            }
        }
        false
    });

    // Deduplicate
    let mut seen = std::collections::HashSet::new();
    props.retain(|p| seen.insert(p.name.clone()));
    props
}

/// Walk all descendants, calling predicate on each. Returns true if predicate ever returns true.
fn walk_descendants(cursor: &mut tree_sitter::TreeCursor, predicate: &mut dyn FnMut(&Node) -> bool) -> bool {
    fn inner(cursor: &mut tree_sitter::TreeCursor, predicate: &mut dyn FnMut(&Node) -> bool) -> bool {
        loop {
            if predicate(&cursor.node()) {
                return true;
            }
            if cursor.goto_first_child() {
                if inner(cursor, predicate) {
                    return true;
                }
                cursor.goto_parent();
            }
            if !cursor.goto_next_sibling() {
                return false;
            }
        }
    }
    if cursor.goto_first_child() {
        let result = inner(cursor, predicate);
        cursor.goto_parent();
        result
    } else {
        false
    }
}

// ─── Route Detection (AST-based) ────────────────────────────────────────────

fn try_promote_route_ast(
    sym: &mut Symbol,
    source: &str,
    lang: Language,
    node: Option<&Node>,
    file_path: &str,
    ctx: &FileContext,
) -> bool {
    if !matches!(sym.kind, Kind::Function | Kind::Method | Kind::Decorator | Kind::Variable) {
        return false;
    }

    let body = sym.source();

    // Python: look for decorator nodes with route patterns
    if lang == Language::Python {
        if let Some(meta) = detect_python_route_ast(node, source, ctx) {
            sym.kind = Kind::Route;
            sym.annotations.push(Annotation::RouteMeta(meta));
            return true;
        }
    }

    // TypeScript: Express/Koa/Next.js
    if matches!(lang, Language::TypeScript | Language::Tsx) {
        // Next.js App Router: export async function GET/POST/PUT/DELETE/PATCH
        if is_exported_http_method(sym, source) {
            let method = sym.name.clone();
            sym.kind = Kind::Route;
            sym.annotations.push(Annotation::RouteMeta(RouteMeta {
                method,
                path: infer_path_from_file(file_path),
                params: vec![],
                branch_count: count_branches_ast(node),
                framework: "nextjs-app".into(),
            }));
            return true;
        }

        // Express-style: app.get("/path", handler) — framework from imports
        if let Some(meta) = detect_express_route_ast(node, source, ctx) {
            sym.kind = Kind::Route;
            sym.annotations.push(Annotation::RouteMeta(meta));
            return true;
        }

        // Next.js Pages API: export default + req/res params
        if body.contains("NextApiRequest") || body.contains("NextApiResponse") {
            sym.kind = Kind::Route;
            sym.annotations.push(Annotation::RouteMeta(RouteMeta {
                method: "ANY".into(),
                path: infer_path_from_file(file_path),
                params: vec![],
                branch_count: count_branches_ast(node),
                framework: "nextjs-pages".into(),
            }));
            return true;
        }
    }

    // Rust: #[get("/path")], #[post("/path")] attributes
    if lang == Language::Rust {
        if let Some(meta) = detect_rust_route_ast(node, source, ctx) {
            sym.kind = Kind::Route;
            sym.annotations.push(Annotation::RouteMeta(meta));
            return true;
        }
    }

    // Java: @GetMapping, @PostMapping, @RequestMapping
    if lang == Language::Java {
        if let Some(meta) = detect_java_route_ast(node, source, ctx) {
            sym.kind = Kind::Route;
            sym.annotations.push(Annotation::RouteMeta(meta));
            return true;
        }
    }

    // Go: HandleFunc, chi/gin/echo patterns
    if lang == Language::Go {
        if let Some(meta) = detect_go_route_ast(node, source, ctx) {
            sym.kind = Kind::Route;
            sym.annotations.push(Annotation::RouteMeta(meta));
            return true;
        }
    }

    false
}

fn is_exported_http_method(sym: &Symbol, _source: &str) -> bool {
    let name = &sym.name;
    matches!(name.as_str(), "GET" | "POST" | "PUT" | "DELETE" | "PATCH" | "HEAD" | "OPTIONS")
}

fn infer_path_from_file(file_path: &str) -> String {
    // Next.js: app/api/users/route.ts → /api/users
    let parts: Vec<&str> = file_path.split('/').collect();
    if let Some(api_idx) = parts.iter().position(|p| *p == "api") {
        let route_parts: Vec<&str> = parts[api_idx..]
            .iter()
            .filter(|p| !matches!(**p, "route.ts" | "route.js" | "index.ts" | "index.js"))
            .copied()
            .collect();
        return format!("/{}", route_parts.join("/"));
    }
    String::new()
}

fn detect_python_route_ast(node: Option<&Node>, source: &str, ctx: &FileContext) -> Option<RouteMeta> {
    let n = node?;
    let mut cursor = n.walk();

    // Look for decorated_definition → decorator with route call
    let mut method = None;
    let mut path = None;

    walk_descendants(&mut cursor, &mut |child| {
        if child.kind() == "decorator" {
            let text = &source[child.byte_range()];
            // @app.get("/path"), @router.post("/path"), @blueprint.route("/path")
            for (prefix, m) in &[
                (".get(", "GET"), (".post(", "POST"), (".put(", "PUT"),
                (".delete(", "DELETE"), (".patch(", "PATCH"), (".route(", "GET"),
            ] {
                if text.contains(prefix) {
                    method = Some(m.to_string());
                    path = extract_first_string_literal(child, source);
                    return true;
                }
            }
        }
        false
    });

    let method = method?;
    let path = path.unwrap_or_default();
    let params = extract_path_params(&path);
    let branch_count = count_branches_ast(Some(n));

    let framework = ctx
        .framework
        .clone()
        .unwrap_or_else(|| "python".into());

    Some(RouteMeta {
        method,
        path,
        params,
        branch_count,
        framework,
    })
}

fn detect_express_route_ast(node: Option<&Node>, source: &str, ctx: &FileContext) -> Option<RouteMeta> {
    let n = node?;
    let mut cursor = n.walk();
    let mut result = None;

    // Framework from imports — express, fastify, koa
    let framework = ctx
        .framework
        .clone()
        .filter(|f| matches!(f.as_str(), "express" | "fastify" | "koa"))
        .unwrap_or_else(|| "express".into());

    walk_descendants(&mut cursor, &mut |child| {
        if child.kind() != "call_expression" {
            return false;
        }
        if let Some(callee) = child.child_by_field_name("function").or_else(|| child.child(0)) {
            if callee.kind() == "member_expression" {
                if let Some(prop) = callee.child_by_field_name("property") {
                    let method_name = &source[prop.byte_range()];
                    let http_method = match method_name {
                        "get" => "GET", "post" => "POST", "put" => "PUT",
                        "delete" => "DELETE", "patch" => "PATCH",
                        _ => return false,
                    };
                    // Check the object is router-like (any identifier — router comes from imports)
                    if let Some(obj) = callee.child_by_field_name("object") {
                        let obj_name = &source[obj.byte_range()];
                        if matches!(obj_name, "app" | "router" | "server" | "express" | "fastify" | "koa") {
                            let path = extract_first_string_literal(child, source).unwrap_or_default();
                            if !path.is_empty() && path.starts_with('/') {
                                let params = extract_path_params(&path);
                                result = Some(RouteMeta {
                                    method: http_method.into(),
                                    path,
                                    params,
                                    branch_count: 0,
                                    framework: framework.clone(),
                                });
                                return true;
                            }
                        }
                    }
                }
            }
        }
        false
    });

    result
}

fn detect_rust_route_ast(node: Option<&Node>, source: &str, ctx: &FileContext) -> Option<RouteMeta> {
    let n = node?;
    let mut cursor = n.walk();
    let mut result = None;

    let framework = ctx
        .framework
        .clone()
        .unwrap_or_else(|| "actix-axum".into());

    walk_descendants(&mut cursor, &mut |child| {
        if child.kind() == "attribute_item" || child.kind() == "attribute" {
            let text = &source[child.byte_range()];
            for (attr, method) in &[
                ("#[get(", "GET"), ("#[post(", "POST"), ("#[put(", "PUT"),
                ("#[delete(", "DELETE"), ("#[patch(", "PATCH"),
            ] {
                if text.contains(attr) {
                    let path = extract_first_string_literal(child, source).unwrap_or_default();
                    let params = extract_path_params(&path);
                    result = Some(RouteMeta {
                        method: method.to_string(),
                        path,
                        params,
                        branch_count: count_branches_ast(Some(n)),
                        framework: framework.clone(),
                    });
                    return true;
                }
            }
        }
        false
    });

    result
}

fn detect_java_route_ast(node: Option<&Node>, source: &str, ctx: &FileContext) -> Option<RouteMeta> {
    let n = node?;
    let mut cursor = n.walk();
    let mut result = None;

    let framework = ctx
        .framework
        .clone()
        .unwrap_or_else(|| "spring".into());

    walk_descendants(&mut cursor, &mut |child| {
        if child.kind() == "marker_annotation" || child.kind() == "annotation" {
            let text = &source[child.byte_range()];
            for (ann, method) in &[
                ("GetMapping", "GET"), ("PostMapping", "POST"), ("PutMapping", "PUT"),
                ("DeleteMapping", "DELETE"), ("PatchMapping", "PATCH"),
                ("RequestMapping", "GET"),
            ] {
                if text.contains(ann) {
                    let path = extract_first_string_literal(child, source).unwrap_or_default();
                    let params = extract_path_params(&path);
                    let actual_method = if text.contains("RequestMapping") && text.contains("POST") {
                        "POST"
                    } else {
                        method
                    };
                    result = Some(RouteMeta {
                        method: actual_method.to_string(),
                        path,
                        params,
                        branch_count: count_branches_ast(Some(n)),
                        framework: framework.clone(),
                    });
                    return true;
                }
            }
        }
        false
    });

    result
}

fn detect_go_route_ast(node: Option<&Node>, source: &str, ctx: &FileContext) -> Option<RouteMeta> {
    let n = node?;
    let mut cursor = n.walk();
    let mut result = None;

    let framework = ctx
        .framework
        .clone()
        .unwrap_or_else(|| "go-http".into());

    walk_descendants(&mut cursor, &mut |child| {
        if child.kind() == "call_expression" {
            if let Some(callee) = child.child(0) {
                let callee_text = &source[callee.byte_range()];
                for (pat, method) in &[
                    ("HandleFunc", "GET"), ("Handle", "GET"),
                    (".Get", "GET"), (".Post", "POST"), (".Put", "PUT"), (".Delete", "DELETE"),
                    (".GET", "GET"), (".POST", "POST"), (".PUT", "PUT"), (".DELETE", "DELETE"),
                ] {
                    if callee_text.ends_with(pat) || callee_text == *pat {
                        let path = extract_first_string_literal(child, source).unwrap_or_default();
                        let params = extract_path_params(&path);
                        result = Some(RouteMeta {
                            method: method.to_string(),
                            path,
                            params,
                            branch_count: count_branches_ast(Some(n)),
                            framework: framework.clone(),
                        });
                        return true;
                    }
                }
            }
        }
        false
    });

    result
}

// ─── Config Detection (AST-based) ───────────────────────────────────────────

fn try_promote_config_ast(
    sym: &mut Symbol,
    source: &str,
    lang: Language,
    node: Option<&Node>,
    file_path: &str,
) -> bool {
    if !matches!(sym.kind, Kind::Function | Kind::Variable | Kind::Constant) {
        return false;
    }

    // Look for env access calls in AST
    if let Some(n) = node {
        if let Some(meta) = detect_env_access_ast(n, source, lang, file_path) {
            sym.kind = Kind::ConfigEntry;
            sym.annotations.push(Annotation::ConfigMeta(meta));
            return true;
        }
    }

    false
}

fn detect_env_access_ast(node: &Node, source: &str, lang: Language, file_path: &str) -> Option<ConfigMeta> {
    let mut cursor = node.walk();
    let mut result = None;

    walk_descendants(&mut cursor, &mut |child| {
        match child.kind() {
            // process.env.KEY (TS/JS)
            "member_expression" if matches!(lang, Language::TypeScript | Language::Tsx) => {
                let text = &source[child.byte_range()];
                if text.starts_with("process.env.") {
                    let key = text.strip_prefix("process.env.").unwrap_or("");
                    if !key.is_empty() && key.chars().all(|c| c.is_alphanumeric() || c == '_') {
                        result = Some(ConfigMeta {
                            key: key.to_string(),
                            default_value: find_default_value(child, source),
                            config_type: "env".into(),
                            source_file: file_path.into(),
                        });
                        return true;
                    }
                }
                if text.starts_with("import.meta.env.") {
                    let key = text.strip_prefix("import.meta.env.").unwrap_or("");
                    if !key.is_empty() {
                        result = Some(ConfigMeta {
                            key: key.to_string(),
                            default_value: find_default_value(child, source),
                            config_type: "env".into(),
                            source_file: file_path.into(),
                        });
                        return true;
                    }
                }
                false
            }
            // os.getenv("KEY"), os.environ.get("KEY") (Python)
            "call_expression" if lang == Language::Python => {
                let text = &source[child.byte_range()];
                if text.contains("getenv") || text.contains("environ") {
                    if let Some(key) = extract_first_string_literal(child, source) {
                        result = Some(ConfigMeta {
                            key,
                            default_value: extract_second_string_literal(child, source),
                            config_type: "env".into(),
                            source_file: file_path.into(),
                        });
                        return true;
                    }
                }
                false
            }
            // std::env::var("KEY") (Rust)
            "call_expression" if lang == Language::Rust => {
                if let Some(callee) = child.child(0) {
                    let callee_text = &source[callee.byte_range()];
                    if callee_text.contains("env::var") || callee_text == "env!" {
                        if let Some(key) = extract_first_string_literal(child, source) {
                            result = Some(ConfigMeta {
                                key,
                                default_value: None,
                                config_type: "env".into(),
                                source_file: file_path.into(),
                            });
                            return true;
                        }
                    }
                }
                false
            }
            // os.Getenv("KEY") (Go)
            "call_expression" if lang == Language::Go => {
                if let Some(callee) = child.child(0) {
                    let callee_text = &source[callee.byte_range()];
                    if callee_text.contains("Getenv") || callee_text.contains("LookupEnv") {
                        if let Some(key) = extract_first_string_literal(child, source) {
                            result = Some(ConfigMeta {
                                key,
                                default_value: None,
                                config_type: "env".into(),
                                source_file: file_path.into(),
                            });
                            return true;
                        }
                    }
                }
                false
            }
            // System.getenv("KEY") (Java)
            "method_invocation" if lang == Language::Java => {
                let text = &source[child.byte_range()];
                if text.contains("getenv") || text.contains("getProperty") {
                    if let Some(key) = extract_first_string_literal(child, source) {
                        result = Some(ConfigMeta {
                            key,
                            default_value: None,
                            config_type: "env".into(),
                            source_file: file_path.into(),
                        });
                        return true;
                    }
                }
                false
            }
            _ => false,
        }
    });

    result
}

// ─── AST Helpers ─────────────────────────────────────────────────────────────

/// Extract first string literal from a node's descendants.
fn extract_first_string_literal(node: &Node, source: &str) -> Option<String> {
    let mut cursor = node.walk();
    let mut result = None;
    walk_descendants(&mut cursor, &mut |child| {
        if child.kind() == "string" || child.kind() == "string_literal" || child.kind() == "template_string" {
            let raw = &source[child.byte_range()];
            let trimmed = raw.trim_matches(|c: char| c == '"' || c == '\'' || c == '`');
            if !trimmed.is_empty() {
                result = Some(trimmed.to_string());
                return true;
            }
        }
        // String content (tree-sitter sometimes wraps string content)
        if child.kind() == "string_content" || child.kind() == "string_fragment" {
            let text = &source[child.byte_range()];
            if !text.is_empty() {
                result = Some(text.to_string());
                return true;
            }
        }
        false
    });
    result
}

/// Extract second string literal (for default values like os.getenv("KEY", "default")).
fn extract_second_string_literal(node: &Node, source: &str) -> Option<String> {
    let mut cursor = node.walk();
    let mut count = 0;
    let mut result = None;
    walk_descendants(&mut cursor, &mut |child| {
        if child.kind() == "string" || child.kind() == "string_literal" || child.kind() == "string_content" || child.kind() == "string_fragment" {
            count += 1;
            if count == 2 {
                let raw = &source[child.byte_range()];
                let trimmed = raw.trim_matches(|c: char| c == '"' || c == '\'' || c == '`');
                result = Some(trimmed.to_string());
                return true;
            }
        }
        false
    });
    result
}

/// Find default value in binary expression: process.env.X || "default"
fn find_default_value(node: &Node, source: &str) -> Option<String> {
    if let Some(parent) = node.parent() {
        if parent.kind() == "binary_expression" {
            // The right side of || is the default
            if let Some(right) = parent.child_by_field_name("right").or_else(|| parent.child(2)) {
                let text = &source[right.byte_range()];
                let trimmed = text.trim().trim_matches(|c: char| c == '"' || c == '\'' || c == '`');
                if !trimmed.is_empty() && trimmed.len() < 100 {
                    return Some(trimmed.to_string());
                }
            }
        }
    }
    None
}

/// Count branch nodes (if_statement, match_expression, switch, ternary) in descendants.
fn count_branches_ast(node: Option<&Node>) -> u16 {
    let Some(n) = node else { return 0 };
    let mut count: u16 = 0;
    let mut cursor = n.walk();
    walk_descendants(&mut cursor, &mut |child| {
        if matches!(child.kind(),
            "if_statement" | "if_expression" | "if_let_expression" |
            "match_expression" | "switch_statement" | "switch_expression" |
            "conditional_expression" | "ternary_expression" |
            "try_statement" | "try_expression" |
            "elif_clause" | "else_clause"
        ) {
            count += 1;
        }
        false
    });
    count
}

/// Extract path parameters from route path.
fn extract_path_params(path: &str) -> Vec<RouteParam> {
    let mut params = Vec::new();
    for segment in path.split('/') {
        // :param (Express)
        if segment.starts_with(':') {
            params.push(RouteParam {
                name: segment[1..].to_string(),
                location: "Path".into(),
                param_type: "string".into(),
                required: true,
            });
        }
        // {param} (Spring, Axum, FastAPI) — also handle {param:type}
        else if segment.starts_with('{') && segment.contains('}') {
            let inner = &segment[1..segment.find('}').unwrap_or(segment.len())];
            let (name, ptype) = if let Some((n, t)) = inner.split_once(':') {
                (n.to_string(), t.to_string())
            } else {
                (inner.to_string(), "string".into())
            };
            params.push(RouteParam {
                name,
                location: "Path".into(),
                param_type: ptype,
                required: true,
            });
        }
        // <param> or <type:param> (Flask)
        else if segment.starts_with('<') && segment.contains('>') {
            let inner = &segment[1..segment.find('>').unwrap_or(segment.len())];
            let (ptype, name) = if let Some((t, n)) = inner.split_once(':') {
                (t.to_string(), n.to_string())
            } else {
                ("string".into(), inner.to_string())
            };
            params.push(RouteParam {
                name,
                location: "Path".into(),
                param_type: ptype,
                required: true,
            });
        }
    }
    params
}

#[cfg(test)]
mod tests {
    use super::*;

    fn make_sym(name: &str, kind: Kind, source: &str) -> Symbol {
        let mut sym = Symbol::new(name.into(), format!("test::{}", name), kind, 0, 1, 10);
        sym.set_source(source);
        sym
    }

    fn parse_tsx(source: &str) -> Tree {
        let mut parser = tree_sitter::Parser::new();
        parser.set_language(&tree_sitter_typescript::LANGUAGE_TSX.into()).unwrap();
        parser.parse(source.as_bytes(), None).unwrap()
    }

    fn parse_python(source: &str) -> Tree {
        let mut parser = tree_sitter::Parser::new();
        parser.set_language(&tree_sitter_python::LANGUAGE.into()).unwrap();
        parser.parse(source.as_bytes(), None).unwrap()
    }

    fn parse_ts(source: &str) -> Tree {
        let mut parser = tree_sitter::Parser::new();
        parser.set_language(&tree_sitter_typescript::LANGUAGE_TYPESCRIPT.into()).unwrap();
        parser.parse(source.as_bytes(), None).unwrap()
    }

    #[test]
    fn ast_detects_react_component() {
        let source = r#"export function LoginForm({ email, onSubmit }) {
    return (
        <form onSubmit={onSubmit}>
            <input type="email" name="email" />
            <button type="submit">Sign In</button>
        </form>
    );
}"#;
        let tree = parse_tsx(source);
        let mut syms = vec![make_sym("LoginForm", Kind::Function, source)];
        enrich_symbols_ast(&mut syms, source, Language::Tsx, "LoginForm.tsx", &tree);
        assert_eq!(syms[0].kind, Kind::Component, "should detect JSX component");
        if let Some(Annotation::ComponentMeta(meta)) = syms[0].annotations.iter().find(|a| matches!(a, Annotation::ComponentMeta(_))) {
            assert!(meta.has_forms, "should detect form");
            assert!(meta.interactive_element_count >= 2, "should count button + input");
            assert!(meta.props.iter().any(|p| p.name == "email"), "should extract email prop");
            assert!(meta.props.iter().any(|p| p.name == "onSubmit"), "should extract onSubmit prop");
        } else {
            panic!("expected ComponentMeta annotation");
        }
    }

    #[test]
    fn ast_rejects_lowercase() {
        let source = "function helper() { return <div/>; }";
        let tree = parse_tsx(source);
        let mut syms = vec![make_sym("helper", Kind::Function, source)];
        enrich_symbols_ast(&mut syms, source, Language::Tsx, "utils.tsx", &tree);
        assert_eq!(syms[0].kind, Kind::Function, "lowercase should not be component");
    }

    #[test]
    fn ast_detects_env_config() {
        let source = r#"const port = process.env.PORT || 3000;"#;
        let tree = parse_ts(source);
        let mut syms = vec![make_sym("port", Kind::Variable, source)];
        enrich_symbols_ast(&mut syms, source, Language::TypeScript, "config.ts", &tree);
        assert_eq!(syms[0].kind, Kind::ConfigEntry);
        if let Some(Annotation::ConfigMeta(meta)) = syms[0].annotations.iter().find(|a| matches!(a, Annotation::ConfigMeta(_))) {
            assert_eq!(meta.key, "PORT");
            assert_eq!(meta.config_type, "env");
        } else {
            panic!("expected ConfigMeta");
        }
    }

    #[test]
    fn ast_detects_nextjs_app_route() {
        let source = r#"export async function POST(request: Request) {
    const body = await request.json();
    return Response.json({ ok: true });
}"#;
        let tree = parse_ts(source);
        let mut syms = vec![make_sym("POST", Kind::Function, source)];
        enrich_symbols_ast(&mut syms, source, Language::TypeScript, "app/api/users/route.ts", &tree);
        assert_eq!(syms[0].kind, Kind::Route);
        if let Some(Annotation::RouteMeta(meta)) = syms[0].annotations.iter().find(|a| matches!(a, Annotation::RouteMeta(_))) {
            assert_eq!(meta.method, "POST");
            assert_eq!(meta.framework, "nextjs-app");
        } else {
            panic!("expected RouteMeta");
        }
    }

    #[test]
    fn framework_from_imports_react() {
        let source = r#"import React from "react";
export function LoginForm() {
    return <form><input /></form>;
}"#;
        let tree = parse_tsx(source);
        let ctx = analyze_file_context(&tree, source, Language::Tsx);
        assert_eq!(ctx.framework.as_deref(), Some("react"));
        assert!(ctx.imports.contains_key("react"));
    }

    #[test]
    fn framework_from_imports_vue() {
        let source = r#"import { defineComponent } from "vue";
export default defineComponent({ name: "Foo" });"#;
        let tree = parse_tsx(source);
        let ctx = analyze_file_context(&tree, source, Language::Tsx);
        assert_eq!(ctx.framework.as_deref(), Some("vue"));
    }

    #[test]
    fn framework_from_imports_express() {
        let source = r#"const express = require("express");
const app = express();
app.get("/api", (req, res) => {});"#;
        let tree = parse_ts(source);
        let ctx = analyze_file_context(&tree, source, Language::TypeScript);
        assert_eq!(ctx.framework.as_deref(), Some("express"));
    }

    #[test]
    fn path_params_all_formats() {
        let express = extract_path_params("/api/users/:id/posts/:postId");
        assert_eq!(express.len(), 2);
        assert_eq!(express[0].name, "id");
        assert_eq!(express[1].name, "postId");

        let spring = extract_path_params("/api/users/{id}");
        assert_eq!(spring.len(), 1);
        assert_eq!(spring[0].name, "id");

        let flask = extract_path_params("/api/users/<int:id>");
        assert_eq!(flask.len(), 1);
        assert_eq!(flask[0].name, "id");
        assert_eq!(flask[0].param_type, "int");

        let fastapi = extract_path_params("/api/users/{id:int}");
        assert_eq!(fastapi.len(), 1);
        assert_eq!(fastapi[0].param_type, "int");
    }
}
