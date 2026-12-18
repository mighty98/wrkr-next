use wrkr_core::issue::{AnalysisLevel, Category, Issue, Severity};
use wrkr_parser::Language;
use tree_sitter::{Node, Tree};

/// Run all Level 1 AST pattern checks for the given language.
pub fn run(tree: &Tree, source: &str, lang: Language, file: &str) -> Vec<Issue> {
    let root = tree.root_node();
    let mut issues = Vec::new();

    // Universal checks (all languages)
    check_unreachable_code(&root, source, lang, file, &mut issues);
    check_empty_catch(&root, source, lang, file, &mut issues);
    check_hardcoded_secrets(&root, source, lang, file, &mut issues);
    check_todo_comments(&root, source, file, &mut issues);
    check_unused_imports(&root, source, lang, file, &mut issues);

    // Language-specific checks
    match lang {
        Language::Rust => {
            check_rust_unwrap(&root, source, file, &mut issues);
            check_rust_unsafe(&root, source, file, &mut issues);
            check_rust_clone_in_loop(&root, source, file, &mut issues);
        }
        Language::TypeScript | Language::Tsx => {
            check_ts_loose_equality(&root, source, file, &mut issues);
            check_ts_any_type(&root, source, file, &mut issues);
            check_ts_console_log(&root, source, file, &mut issues);
        }
        Language::Python => {
            check_py_bare_except(&root, source, file, &mut issues);
            check_py_mutable_default(&root, source, file, &mut issues);
            check_py_is_literal(&root, source, file, &mut issues);
        }
        Language::Go => {
            check_go_ignored_error(&root, source, file, &mut issues);
            check_go_defer_in_loop(&root, source, file, &mut issues);
        }
        Language::Java => {
            check_java_string_equality(&root, source, file, &mut issues);
        }
        Language::C => {
            check_c_null_deref(&root, source, file, &mut issues);
        }
        Language::Cpp => {
            check_cpp_raw_pointer(&root, source, file, &mut issues);
        }
        Language::Html | Language::Php | Language::Ruby | Language::Kotlin | Language::Swift | Language::Scala => {
            // No language-specific AST checks
        }
    }

    issues
}

// ---------------------------------------------------------------------------
// Helper: recursive node walker
// ---------------------------------------------------------------------------

fn walk<F: FnMut(&Node)>(node: &Node, f: &mut F) {
    f(node);
    let mut cursor = node.walk();
    for child in node.children(&mut cursor) {
        walk(&child, f);
    }
}

fn node_text<'a>(node: &Node, source: &'a str) -> &'a str {
    &source[node.byte_range()]
}

fn make_issue(
    file: &str,
    node: &Node,
    severity: Severity,
    code: &'static str,
    message: String,
    category: Category,
) -> Issue {
    Issue {
        file: file.to_string(),
        line: node.start_position().row as u32 + 1,
        col: node.start_position().column as u32,
        end_line: node.end_position().row as u32 + 1,
        end_col: node.end_position().column as u32,
        severity,
        code,
        message,
        category,
        level: AnalysisLevel::AstPattern,
        fix: None,
    }
}

// ---------------------------------------------------------------------------
// Universal: Unreachable code after return/throw/break/continue (WRKR01)
// ---------------------------------------------------------------------------

fn is_terminal_statement(kind: &str) -> bool {
    matches!(
        kind,
        "return_statement"
            | "throw_statement"
            | "break_statement"
            | "continue_statement"
            | "raise_statement" // Python
    )
}

fn check_unreachable_code(
    root: &Node,
    _source: &str,
    _lang: Language,
    file: &str,
    issues: &mut Vec<Issue>,
) {
    walk(root, &mut |node| {
        if !is_terminal_statement(node.kind()) {
            return;
        }
        let Some(parent) = node.parent() else { return };
        let is_block = matches!(
            parent.kind(),
            "block" | "statement_block" | "compound_statement" | "source_file"
        );
        if !is_block {
            return;
        }
        // Find this node's index among siblings and check if anything follows
        let idx = (0..parent.child_count() as u32)
            .find(|&i| parent.child(i).map_or(false, |c| c.id() == node.id()));
        if let Some(i) = idx {
            if (i + 1) < parent.named_child_count() as u32 {
                // Only flag the next sibling as unreachable, skip comments
                for j in (i + 1)..parent.child_count() as u32 {
                    if let Some(next) = parent.child(j) {
                        if next.is_named() && next.kind() != "comment" {
                            issues.push(make_issue(
                                file,
                                &next,
                                Severity::Warning,
                                "WRKR01",
                                "unreachable code after return/throw/break".into(),
                                Category::Bug,
                            ));
                            break;
                        }
                    }
                }
            }
        }
    });
}

// ---------------------------------------------------------------------------
// Universal: Empty catch/except block (WRKR02)
// ---------------------------------------------------------------------------

fn check_empty_catch(
    root: &Node,
    _source: &str,
    lang: Language,
    file: &str,
    issues: &mut Vec<Issue>,
) {
    let catch_kinds: &[&str] = match lang {
        Language::Python => &["except_clause"],
        Language::Go => &[], // Go uses if err != nil, not try/catch
        Language::Java => &["catch_clause"],
        Language::C | Language::Cpp => &[], // C/C++ use different error handling
        _ => &["catch_clause"],
    };
    if catch_kinds.is_empty() {
        return;
    }

    walk(root, &mut |node| {
        if !catch_kinds.contains(&node.kind()) {
            return;
        }
        let body = find_body_child(node, lang);
        if let Some(body) = body {
            if body.named_child_count() == 0 {
                issues.push(make_issue(
                    file,
                    node,
                    Severity::Warning,
                    "WRKR02",
                    "empty catch/except block — errors are silently swallowed".into(),
                    Category::Bug,
                ));
            }
        }
    });
}

fn find_body_child<'a>(node: &Node<'a>, lang: Language) -> Option<Node<'a>> {
    let body_kind = match lang {
        Language::Python => "block",
        _ => "statement_block",
    };
    let mut cursor = node.walk();
    for child in node.children(&mut cursor) {
        if child.kind() == body_kind {
            return Some(child);
        }
    }
    None
}

// ---------------------------------------------------------------------------
// Universal: Hardcoded secrets (WRKR03)
// ---------------------------------------------------------------------------

const SECRET_PATTERNS: &[&str] = &[
    "password", "passwd", "secret", "api_key", "apikey", "api-key",
    "token", "auth_token", "private_key", "access_key", "secret_key",
    "aws_secret", "db_password", "database_password",
];

fn check_hardcoded_secrets(
    root: &Node,
    source: &str,
    _lang: Language,
    file: &str,
    issues: &mut Vec<Issue>,
) {
    walk(root, &mut |node| {
        let is_assignment = matches!(
            node.kind(),
            "assignment"
                | "variable_declarator"
                | "let_declaration"
                | "short_var_declaration"
                | "lexical_declaration"
                | "pair" // object literal key: value
        );
        if !is_assignment {
            return;
        }

        let text = node_text(node, source).to_lowercase();
        for &pat in SECRET_PATTERNS {
            if text.contains(pat) {
                // Check if the assigned value is a string literal (not an env var or function call)
                let has_string_literal = has_child_kind(node, &[
                    "string", "string_literal", "template_string", "raw_string_literal",
                    "interpreted_string_literal",
                ]);
                if has_string_literal {
                    issues.push(make_issue(
                        file,
                        node,
                        Severity::Error,
                        "WRKR03",
                        format!("potential hardcoded secret (matched '{}')", pat),
                        Category::Security,
                    ));
                    break;
                }
            }
        }
    });
}

fn has_child_kind(node: &Node, kinds: &[&str]) -> bool {
    let mut found = false;
    walk(node, &mut |child| {
        if kinds.contains(&child.kind()) {
            found = true;
        }
    });
    found
}

// ---------------------------------------------------------------------------
// Universal: TODO/FIXME/HACK comments (WRKR04)
// ---------------------------------------------------------------------------

fn check_todo_comments(
    root: &Node,
    source: &str,
    file: &str,
    issues: &mut Vec<Issue>,
) {
    walk(root, &mut |node| {
        if node.kind() != "comment" && node.kind() != "line_comment" && node.kind() != "block_comment" {
            return;
        }
        let text = node_text(node, source).to_uppercase();
        for tag in &["TODO", "FIXME", "HACK", "XXX"] {
            if text.contains(tag) {
                issues.push(make_issue(
                    file,
                    node,
                    Severity::Hint,
                    "WRKR04",
                    format!("{} comment found", tag),
                    Category::CodeSmell,
                ));
                break;
            }
        }
    });
}

// ---------------------------------------------------------------------------
// Universal: Unused imports (WRKR05)
// ---------------------------------------------------------------------------

/// Position snapshot for an import node (avoids storing tree-sitter Node which has lifetime issues).
struct ImportPos {
    row: u32,
    col: u32,
    end_row: u32,
    end_col: u32,
}

impl ImportPos {
    fn from_node(node: &Node) -> Self {
        Self {
            row: node.start_position().row as u32,
            col: node.start_position().column as u32,
            end_row: node.end_position().row as u32,
            end_col: node.end_position().column as u32,
        }
    }
}

fn check_unused_imports(
    root: &Node,
    source: &str,
    lang: Language,
    file: &str,
    issues: &mut Vec<Issue>,
) {
    let mut imported_names: Vec<(String, ImportPos)> = Vec::new();

    walk(root, &mut |node| {
        match lang {
            Language::Python => {
                if node.kind() == "import_from_statement" || node.kind() == "import_statement" {
                    collect_python_imports(node, source, &mut imported_names);
                }
            }
            Language::TypeScript | Language::Tsx => {
                if node.kind() == "import_statement" || node.kind() == "import_declaration" {
                    collect_ts_imports(node, source, &mut imported_names);
                }
            }
            Language::Go => {
                if node.kind() == "import_spec" {
                    collect_go_imports(node, source, &mut imported_names);
                }
            }
            Language::Rust => {
                if node.kind() == "use_declaration" {
                    collect_rust_imports(node, source, &mut imported_names);
                }
            }
            Language::Java => {
                if node.kind() == "import_declaration" {
                    collect_java_imports(node, source, &mut imported_names);
                }
            }
            Language::C | Language::Cpp => {
                if node.kind() == "preproc_include" {
                    collect_c_include(node, source, &mut imported_names);
                }
            }
            Language::Html | Language::Php | Language::Ruby | Language::Kotlin | Language::Swift | Language::Scala => {}
        }
    });

    for (name, pos) in &imported_names {
        if name.starts_with('_') || name == "*" {
            continue;
        }
        let import_line = pos.row;
        let mut used = false;
        walk(root, &mut |node| {
            if used {
                return;
            }
            if node.kind() == "identifier" || node.kind() == "type_identifier" {
                if node.start_position().row as u32 != import_line && node_text(node, source) == name.as_str() {
                    used = true;
                }
            }
        });
        if !used {
            issues.push(Issue {
                file: file.to_string(),
                line: pos.row + 1,
                col: pos.col,
                end_line: pos.end_row + 1,
                end_col: pos.end_col,
                severity: Severity::Warning,
                code: "WRKR05",
                message: format!("unused import '{}'", name),
                category: Category::CodeSmell,
                level: AnalysisLevel::AstPattern,
                fix: None,
            });
        }
    }
}

fn collect_python_imports(node: &Node, source: &str, out: &mut Vec<(String, ImportPos)>) {
    let mut cursor = node.walk();
    for child in node.children(&mut cursor) {
        if child.kind() == "dotted_name" || child.kind() == "aliased_import" {
            if child.kind() == "aliased_import" {
                let mut c2 = child.walk();
                for gc in child.children(&mut c2) {
                    if gc.kind() == "identifier" {
                        out.push((node_text(&gc, source).to_string(), ImportPos::from_node(node)));
                    }
                }
            } else {
                let text = node_text(&child, source);
                if let Some(last) = text.rsplit('.').next() {
                    out.push((last.to_string(), ImportPos::from_node(node)));
                }
            }
        }
    }
}

fn collect_ts_imports(node: &Node, source: &str, out: &mut Vec<(String, ImportPos)>) {
    walk(node, &mut |child| {
        if child.kind() == "identifier" || child.kind() == "import_specifier" {
            let text = node_text(child, source);
            let name = text.split_whitespace().last().unwrap_or(text);
            if !name.is_empty() && name != "from" && name != "import" && name != "as" {
                out.push((name.to_string(), ImportPos::from_node(node)));
            }
        }
    });
}

fn collect_go_imports(node: &Node, source: &str, out: &mut Vec<(String, ImportPos)>) {
    let text = node_text(node, source).trim().trim_matches('"');
    if let Some(last) = text.rsplit('/').next() {
        out.push((last.to_string(), ImportPos::from_node(node)));
    }
}

fn collect_rust_imports(node: &Node, source: &str, out: &mut Vec<(String, ImportPos)>) {
    // For Rust `use` declarations, only extract the *imported names* — the leaf
    // identifiers that are actually brought into scope, not path segments.
    // e.g. `use std::path::Path;` → only "Path", not "std" or "path"
    // e.g. `use std::collections::{HashMap, HashSet};` → "HashMap", "HashSet"
    // e.g. `use crate::foo as bar;` → "bar"
    // e.g. `pub use crate::issue::Issue;` → "Issue" (re-export, still used as identifier)
    let text = node_text(node, source).trim();

    // Skip `pub use` re-exports — they're intentionally bringing names into the module's public API
    if text.starts_with("pub use") || text.starts_with("pub(crate) use") {
        return;
    }

    // Check for use_list: `use foo::{A, B, C};`
    let mut has_use_list = false;
    walk(node, &mut |child| {
        if child.kind() == "use_list" {
            has_use_list = true;
            let mut cursor = child.walk();
            for item in child.children(&mut cursor) {
                // Each item in use_list can be identifier, type_identifier, or use_as_clause
                if item.kind() == "identifier" || item.kind() == "type_identifier" {
                    let name = node_text(&item, source);
                    if !name.is_empty() {
                        out.push((name.to_string(), ImportPos::from_node(node)));
                    }
                } else if item.kind() == "use_as_clause" {
                    // `Foo as Bar` → "Bar" is the imported name
                    if let Some(alias) = item.child_by_field_name("alias") {
                        let name = node_text(&alias, source);
                        if !name.is_empty() {
                            out.push((name.to_string(), ImportPos::from_node(node)));
                        }
                    }
                }
            }
        }
    });
    if has_use_list {
        return;
    }

    // Check for use_as_clause: `use foo::Bar as Baz;`
    let mut has_alias = false;
    walk(node, &mut |child| {
        if child.kind() == "use_as_clause" {
            has_alias = true;
            if let Some(alias) = child.child_by_field_name("alias") {
                let name = node_text(&alias, source);
                if !name.is_empty() {
                    out.push((name.to_string(), ImportPos::from_node(node)));
                }
            }
        }
    });
    if has_alias {
        return;
    }

    // Simple `use foo::bar::Leaf;` → extract just the last segment
    // The last identifier/type_identifier that's a child of a scoped_identifier is the leaf
    let stripped = text.strip_prefix("use ").unwrap_or(text);
    let stripped = stripped.strip_suffix(';').unwrap_or(stripped).trim();
    if let Some(last) = stripped.rsplit("::").next() {
        let last = last.trim();
        if !last.is_empty() && last != "*" && last != "self" {
            out.push((last.to_string(), ImportPos::from_node(node)));
        }
    }
}

fn collect_c_include(node: &Node, source: &str, out: &mut Vec<(String, ImportPos)>) {
    // #include "foo.h" or #include <foo.h> — extract "foo" or "foo.h" as the import name
    let text = node_text(node, source).trim();
    let rest = text
        .strip_prefix("#include")
        .unwrap_or(text)
        .trim()
        .trim_matches(|c| c == '"' || c == '<' || c == '>');
    if let Some(name) = rest.split('/').last() {
        let base = name.strip_suffix(".h").unwrap_or(name);
        if !base.is_empty() {
            out.push((base.to_string(), ImportPos::from_node(node)));
        }
    }
}

fn collect_java_imports(node: &Node, source: &str, out: &mut Vec<(String, ImportPos)>) {
    let text = node_text(node, source);
    let cleaned = text.trim().trim_end_matches(';').trim();
    if let Some(last) = cleaned.rsplit('.').next() {
        if last != "*" {
            out.push((last.to_string(), ImportPos::from_node(node)));
        }
    }
}

// ---------------------------------------------------------------------------
// Rust: .unwrap() on Result/Option (WRKR10)
// ---------------------------------------------------------------------------

fn check_rust_unwrap(
    root: &Node,
    source: &str,
    file: &str,
    issues: &mut Vec<Issue>,
) {
    walk(root, &mut |node| {
        if node.kind() != "call_expression" {
            return;
        }
        // Look for .unwrap() pattern: function child is a field_expression with field "unwrap"
        if let Some(func) = node.child_by_field_name("function") {
            if func.kind() == "field_expression" {
                if let Some(field) = func.child_by_field_name("field") {
                    let name = node_text(&field, source);
                    if name == "unwrap" || name == "expect" {
                        issues.push(make_issue(
                            file,
                            node,
                            Severity::Warning,
                            "WRKR10",
                            format!(".{}() can panic — consider proper error handling", name),
                            Category::Bug,
                        ));
                    }
                }
            }
        }
    });
}

// ---------------------------------------------------------------------------
// Rust: unsafe blocks (WRKR11)
// ---------------------------------------------------------------------------

fn check_rust_unsafe(
    root: &Node,
    _source: &str,
    file: &str,
    issues: &mut Vec<Issue>,
) {
    walk(root, &mut |node| {
        if node.kind() == "unsafe_block" {
            issues.push(make_issue(
                file,
                node,
                Severity::Info,
                "WRKR11",
                "unsafe block — requires manual review for memory safety".into(),
                Category::Security,
            ));
        }
    });
}

// ---------------------------------------------------------------------------
// Rust: .clone() inside loop body (WRKR12)
// ---------------------------------------------------------------------------

fn check_rust_clone_in_loop(
    root: &Node,
    source: &str,
    file: &str,
    issues: &mut Vec<Issue>,
) {
    walk(root, &mut |node| {
        let is_loop = matches!(node.kind(), "for_expression" | "while_expression" | "loop_expression");
        if !is_loop {
            return;
        }
        walk(node, &mut |inner| {
            if inner.kind() == "call_expression" {
                if let Some(func) = inner.child_by_field_name("function") {
                    if func.kind() == "field_expression" {
                        if let Some(field) = func.child_by_field_name("field") {
                            if node_text(&field, source) == "clone" {
                                issues.push(make_issue(
                                    file,
                                    inner,
                                    Severity::Info,
                                    "WRKR12",
                                    ".clone() inside loop — potential unnecessary allocation".into(),
                                    Category::Performance,
                                ));
                            }
                        }
                    }
                }
            }
        });
    });
}

// ---------------------------------------------------------------------------
// TypeScript/JS: == instead of === (WRKR20)
// ---------------------------------------------------------------------------

fn check_ts_loose_equality(
    root: &Node,
    source: &str,
    file: &str,
    issues: &mut Vec<Issue>,
) {
    walk(root, &mut |node| {
        if node.kind() != "binary_expression" {
            return;
        }
        let text = node_text(node, source);
        // Check operator child
        let mut cursor = node.walk();
        for child in node.children(&mut cursor) {
            let t = node_text(&child, source);
            if t == "==" || t == "!=" {
                // Make sure it's not === or !==
                if !text.contains("===") && !text.contains("!==") {
                    let replacement = if t == "==" { "===" } else { "!==" };
                    issues.push(make_issue(
                        file,
                        node,
                        Severity::Warning,
                        "WRKR20",
                        format!("loose equality '{}' — use '{}' for type-safe comparison", t, replacement),
                        Category::Bug,
                    ));
                    break;
                }
            }
        }
    });
}

// ---------------------------------------------------------------------------
// TypeScript: 'any' type annotation (WRKR21)
// ---------------------------------------------------------------------------

fn check_ts_any_type(
    root: &Node,
    source: &str,
    file: &str,
    issues: &mut Vec<Issue>,
) {
    walk(root, &mut |node| {
        if node.kind() == "predefined_type" && node_text(node, source) == "any" {
            issues.push(make_issue(
                file,
                node,
                Severity::Warning,
                "WRKR21",
                "'any' type disables type checking — use a specific type or 'unknown'".into(),
                Category::CodeSmell,
            ));
        }
    });
}

// ---------------------------------------------------------------------------
// TypeScript/JS: console.log left in code (WRKR22)
// ---------------------------------------------------------------------------

fn check_ts_console_log(
    root: &Node,
    source: &str,
    file: &str,
    issues: &mut Vec<Issue>,
) {
    walk(root, &mut |node| {
        if node.kind() != "call_expression" {
            return;
        }
        if let Some(func) = node.child(0) {
            if func.kind() == "member_expression" {
                let text = node_text(&func, source);
                if text.starts_with("console.") {
                    issues.push(make_issue(
                        file,
                        node,
                        Severity::Hint,
                        "WRKR22",
                        "console.log/warn/error left in code".into(),
                        Category::CodeSmell,
                    ));
                }
            }
        }
    });
}

// ---------------------------------------------------------------------------
// Python: bare except (WRKR30)
// ---------------------------------------------------------------------------

fn check_py_bare_except(
    root: &Node,
    source: &str,
    file: &str,
    issues: &mut Vec<Issue>,
) {
    walk(root, &mut |node| {
        if node.kind() != "except_clause" {
            return;
        }
        // A bare except has no exception type child
        let text = node_text(node, source);
        let first_line = text.lines().next().unwrap_or("");
        // "except:" with no type
        if first_line.trim() == "except:" || first_line.trim().starts_with("except:") {
            issues.push(make_issue(
                file,
                node,
                Severity::Warning,
                "WRKR30",
                "bare 'except:' catches everything including SystemExit/KeyboardInterrupt".into(),
                Category::Bug,
            ));
        }
    });
}

// ---------------------------------------------------------------------------
// Python: mutable default argument (WRKR31)
// ---------------------------------------------------------------------------

fn check_py_mutable_default(
    root: &Node,
    _source: &str,
    file: &str,
    issues: &mut Vec<Issue>,
) {
    walk(root, &mut |node| {
        if node.kind() != "default_parameter" {
            return;
        }
        // Check if the default value is a mutable literal (list, dict, set)
        let mut cursor = node.walk();
        for child in node.children(&mut cursor) {
            if matches!(child.kind(), "list" | "dictionary" | "set") {
                issues.push(make_issue(
                    file,
                    node,
                    Severity::Warning,
                    "WRKR31",
                    "mutable default argument — shared across calls, use None and create inside function".into(),
                    Category::Bug,
                ));
                break;
            }
        }
    });
}

// ---------------------------------------------------------------------------
// Python: 'is' comparison with literals (WRKR32)
// ---------------------------------------------------------------------------

fn check_py_is_literal(
    root: &Node,
    source: &str,
    file: &str,
    issues: &mut Vec<Issue>,
) {
    walk(root, &mut |node| {
        if node.kind() != "comparison_operator" {
            return;
        }
        let text = node_text(node, source);
        if !text.contains(" is ") {
            return;
        }
        // Check if either side is a numeric or string literal
        let mut cursor = node.walk();
        for child in node.children(&mut cursor) {
            if matches!(child.kind(), "integer" | "float" | "string") {
                issues.push(make_issue(
                    file,
                    node,
                    Severity::Warning,
                    "WRKR32",
                    "'is' compares identity not value — use '==' for literal comparison".into(),
                    Category::Bug,
                ));
                break;
            }
        }
    });
}

// ---------------------------------------------------------------------------
// Go: ignored error return (WRKR40)
// ---------------------------------------------------------------------------

fn check_go_ignored_error(
    root: &Node,
    source: &str,
    file: &str,
    issues: &mut Vec<Issue>,
) {
    walk(root, &mut |node| {
        // Short var declaration: a, _ := foo()
        if node.kind() != "short_var_declaration" && node.kind() != "assignment_statement" {
            return;
        }
        let text = node_text(node, source);
        // Check if the left side contains a blank identifier for what looks like an error return
        if text.contains("_, _") || text.ends_with("_ :=") {
            // Multi-return where last value (likely error) is discarded
            let lhs = text.split(":=").next().or_else(|| text.split('=').next()).unwrap_or("");
            let parts: Vec<&str> = lhs.split(',').map(|s| s.trim()).collect();
            if parts.len() >= 2 && parts.last().map_or(false, |p| p.trim() == "_") {
                issues.push(make_issue(
                    file,
                    node,
                    Severity::Warning,
                    "WRKR40",
                    "error return value ignored — handle or explicitly document why".into(),
                    Category::Bug,
                ));
            }
        }
    });
}

// ---------------------------------------------------------------------------
// Go: defer inside loop (WRKR41)
// ---------------------------------------------------------------------------

fn check_go_defer_in_loop(
    root: &Node,
    _source: &str,
    file: &str,
    issues: &mut Vec<Issue>,
) {
    walk(root, &mut |node| {
        let is_loop = matches!(node.kind(), "for_statement");
        if !is_loop {
            return;
        }
        walk(node, &mut |inner| {
            if inner.kind() == "defer_statement" {
                issues.push(make_issue(
                    file,
                    inner,
                    Severity::Warning,
                    "WRKR41",
                    "defer inside loop — deferred calls accumulate until function returns".into(),
                    Category::Bug,
                ));
            }
        });
    });
}

// ---------------------------------------------------------------------------
// C: potential null dereference (WRKR60)
// ---------------------------------------------------------------------------

fn check_c_null_deref(
    root: &Node,
    source: &str,
    file: &str,
    issues: &mut Vec<Issue>,
) {
    walk(root, &mut |node| {
        // Simplified: flag pointer dereference (*p)
        if node.kind() == "pointer_expression"
            || (node.kind() == "unary_expression" && node_text(node, source).starts_with('*'))
        {
            issues.push(make_issue(
                file,
                node,
                Severity::Warning,
                "WRKR60",
                "potential null pointer dereference — ensure pointer is checked before use".into(),
                Category::Bug,
            ));
        }
    });
}

// ---------------------------------------------------------------------------
// C++: raw pointer new without delete (WRKR61)
// ---------------------------------------------------------------------------

fn check_cpp_raw_pointer(
    root: &Node,
    _source: &str,
    file: &str,
    issues: &mut Vec<Issue>,
) {
    walk(root, &mut |node| {
        if node.kind() != "new_expression" {
            return;
        }
        // Simplified: flag `new` usage; a full check would verify matching delete
        issues.push(make_issue(
            file,
            node,
            Severity::Info,
            "WRKR61",
            "raw pointer from 'new' — ensure matching 'delete' or prefer smart pointers".into(),
            Category::CodeSmell,
        ));
    });
}

// ---------------------------------------------------------------------------
// Java: == on strings (WRKR50)
// ---------------------------------------------------------------------------

fn check_java_string_equality(
    root: &Node,
    source: &str,
    file: &str,
    issues: &mut Vec<Issue>,
) {
    walk(root, &mut |node| {
        if node.kind() != "binary_expression" {
            return;
        }
        // Check for == operator
        let mut has_eq = false;
        let mut has_string = false;
        let mut cursor = node.walk();
        for child in node.children(&mut cursor) {
            let t = node_text(&child, source);
            if t == "==" || t == "!=" {
                has_eq = true;
            }
            if child.kind() == "string_literal" || child.kind() == "identifier" {
                // Heuristic: if one side is a string literal, flag it
                if child.kind() == "string_literal" {
                    has_string = true;
                }
            }
        }
        if has_eq && has_string {
            issues.push(make_issue(
                file,
                node,
                Severity::Warning,
                "WRKR50",
                "string comparison with == — use .equals() for value comparison".into(),
                Category::Bug,
            ));
        }
    });
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

#[cfg(test)]
mod tests {
    use super::*;

    fn parse_and_check(source: &str, lang: Language) -> Vec<Issue> {
        let grammar = lang.grammar();
        let mut parser = tree_sitter::Parser::new();
        parser.set_language(&grammar).unwrap();
        let tree = parser.parse(source.as_bytes(), None).unwrap();
        run(&tree, source, lang, "test.rs")
    }

    #[test]
    fn rust_unwrap_detected() {
        let issues = parse_and_check(
            r#"fn main() {
    let x = some_func().unwrap();
    let y = other().expect("msg");
}"#,
            Language::Rust,
        );
        let unwrap_issues: Vec<_> = issues.iter().filter(|i| i.code == "WRKR10").collect();
        assert!(unwrap_issues.len() >= 2, "should detect unwrap and expect: {:?}", unwrap_issues);
    }

    #[test]
    fn rust_unsafe_detected() {
        let issues = parse_and_check(
            r#"fn main() {
    unsafe { std::ptr::null::<u8>().read() };
}"#,
            Language::Rust,
        );
        assert!(issues.iter().any(|i| i.code == "WRKR11"), "should detect unsafe block");
    }

    #[test]
    fn ts_loose_equality_detected() {
        let issues = parse_and_check(
            r#"function check(x: any) {
    if (x == null) { return; }
    if (x === "ok") { return; }
}"#,
            Language::TypeScript,
        );
        let loose = issues.iter().filter(|i| i.code == "WRKR20").count();
        assert_eq!(loose, 1, "should detect one loose equality");
    }

    #[test]
    fn python_bare_except_detected() {
        let issues = parse_and_check(
            r#"try:
    do_something()
except:
    pass
"#,
            Language::Python,
        );
        assert!(issues.iter().any(|i| i.code == "WRKR30"), "should detect bare except");
    }

    #[test]
    fn python_mutable_default_detected() {
        let issues = parse_and_check(
            r#"def foo(x=[]):
    x.append(1)
    return x
"#,
            Language::Python,
        );
        assert!(issues.iter().any(|i| i.code == "WRKR31"), "should detect mutable default");
    }

    #[test]
    fn go_defer_in_loop_detected() {
        let issues = parse_and_check(
            r#"package main
func process() {
    for i := 0; i < 10; i++ {
        f := open()
        defer f.Close()
    }
}"#,
            Language::Go,
        );
        assert!(issues.iter().any(|i| i.code == "WRKR41"), "should detect defer in loop");
    }
}
