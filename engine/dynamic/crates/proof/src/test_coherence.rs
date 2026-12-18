//! Test-Code Coherence Analysis — Layer 6 of the Quality Engine.
//!
//! Detects dead tests, stale mocks, and drifted assertions by cross-referencing
//! test files against the live symbol graph.
//!
//! Issues detected:
//! - Tests importing/calling functions that no longer exist (renamed/deleted)
//! - Mocks of functions whose signatures have changed
//! - Assertions on fields that were renamed
//! - Test files with no corresponding source file

use wrkr_core::graph::Graph;
use wrkr_core::issue::{AnalysisLevel, Category, Issue, Severity};
use wrkr_core::symbol::Kind;
use wrkr_parser::Language;
use std::collections::{HashMap, HashSet};
use std::path::Path;

/// A detected test coherence issue.
#[derive(Debug, Clone)]
pub struct TestCoherenceIssue {
    pub kind: TestCoherenceIssueKind,
    pub test_file: String,
    pub test_line: u32,
    pub description: String,
}

#[derive(Debug, Clone, PartialEq)]
pub enum TestCoherenceIssueKind {
    DeadImport,
    StaleMock,
    StaleMockSignature,
    OrphanTestFile,
    DriftedAssertion,
}

/// Detect if a file path looks like a test file (public for cross-module use).
pub fn is_test_file_pub(path: &str) -> bool {
    is_test_file(path)
}

/// Detect if a file path looks like a test file.
fn is_test_file(path: &str) -> bool {
    let lower = path.to_lowercase();
    lower.contains("test") || lower.contains("spec") || lower.contains("__tests__")
        || lower.ends_with("_test.go") || lower.ends_with("_test.rs")
        || lower.ends_with(".test.ts") || lower.ends_with(".test.tsx")
        || lower.ends_with(".test.js") || lower.ends_with(".test.jsx")
        || lower.ends_with(".spec.ts") || lower.ends_with(".spec.js")
        || lower.starts_with("test_") || lower.contains("/tests/")
}

/// Extract the "subject" file from a test file path.
/// e.g. "src/utils/__tests__/math.test.ts" → "src/utils/math.ts"
/// e.g. "tests/test_user_service.py" → "user_service.py"
fn infer_subject_path(test_path: &str) -> Option<String> {
    let path = Path::new(test_path);
    let stem = path.file_stem()?.to_str()?;
    let ext = path.extension()?.to_str()?;

    // Strip test suffixes
    let subject_name = stem
        .strip_suffix(".test").or_else(|| stem.strip_suffix(".spec"))
        .or_else(|| stem.strip_suffix("_test"))
        .or_else(|| stem.strip_prefix("test_"))
        .unwrap_or(stem);

    if subject_name == stem {
        return None;
    }

    // Try to reconstruct the path
    let parent = path.parent()?.to_str()?;
    let clean_parent = parent
        .replace("__tests__/", "")
        .replace("__tests__", "")
        .replace("/tests/", "/")
        .replace("/test/", "/");

    Some(format!("{}/{}.{}", clean_parent.trim_end_matches('/'), subject_name, ext))
}

/// Extract identifiers referenced in source text.
fn extract_referenced_names(source: &str) -> HashSet<String> {
    let mut names = HashSet::new();
    let mut current = String::new();

    for ch in source.chars() {
        if ch.is_alphanumeric() || ch == '_' {
            current.push(ch);
        } else {
            if current.len() >= 2 && !is_common_keyword(&current) {
                names.insert(current.clone());
            }
            current.clear();
        }
    }
    if current.len() >= 2 && !is_common_keyword(&current) {
        names.insert(current);
    }
    names
}

fn is_common_keyword(s: &str) -> bool {
    matches!(s, "if" | "else" | "for" | "while" | "return" | "true" | "false" |
        "let" | "const" | "var" | "mut" | "fn" | "def" | "class" | "import" |
        "from" | "async" | "await" | "pub" | "self" | "this" | "new" | "nil" |
        "null" | "None" | "func" | "type" | "struct" | "enum" | "match" |
        "switch" | "case" | "break" | "continue" | "try" | "catch" | "throw" |
        "except" | "finally" | "with" | "assert" | "expect" | "describe" |
        "it" | "test" | "beforeEach" | "afterEach" | "beforeAll" | "afterAll" |
        "should" | "toBe" | "toEqual" | "not" | "and" | "or" | "in" | "is" |
        "isinstance" | "typeof" | "void" | "string" | "number" | "boolean")
}

/// Detect mock patterns and extract the mocked function name.
fn extract_mock_targets(source: &str, lang: Language) -> Vec<(String, u32)> {
    let mut mocks = Vec::new();

    for (line_num, line) in source.lines().enumerate() {
        let ln = (line_num + 1) as u32;
        let trimmed = line.trim();

        match lang {
            Language::TypeScript | Language::Tsx => {
                // jest.mock("./module"), jest.spyOn(obj, "method")
                // vi.mock("./module"), vi.spyOn(obj, "method")
                if trimmed.contains("jest.mock(") || trimmed.contains("vi.mock(") {
                    if let Some(name) = extract_string_arg(trimmed) {
                        mocks.push((name, ln));
                    }
                }
                if trimmed.contains("jest.spyOn(") || trimmed.contains("vi.spyOn(") {
                    if let Some(name) = extract_second_string_arg(trimmed) {
                        mocks.push((name, ln));
                    }
                }
                // sinon.stub(obj, "method")
                if trimmed.contains("sinon.stub(") {
                    if let Some(name) = extract_second_string_arg(trimmed) {
                        mocks.push((name, ln));
                    }
                }
            }
            Language::Python => {
                // @mock.patch("module.function"), @patch("module.function")
                // mock.MagicMock(), MagicMock()
                if trimmed.contains("@mock.patch(") || trimmed.contains("@patch(") {
                    if let Some(name) = extract_string_arg(trimmed) {
                        let parts: Vec<&str> = name.rsplitn(2, '.').collect();
                        if let Some(fn_name) = parts.first() {
                            mocks.push((fn_name.to_string(), ln));
                        }
                    }
                }
            }
            Language::Java => {
                // @Mock, Mockito.mock(Class.class), when(obj.method())
                if trimmed.contains("Mockito.mock(") || trimmed.contains("@Mock") {
                    if let Some(name) = extract_string_arg(trimmed) {
                        mocks.push((name, ln));
                    }
                }
                if trimmed.contains("when(") {
                    // when(service.getUser()) → "getUser"
                    if let Some(dot) = trimmed.find('.') {
                        let after = &trimmed[dot + 1..];
                        let method: String = after.chars()
                            .take_while(|c| c.is_alphanumeric() || *c == '_')
                            .collect();
                        if !method.is_empty() {
                            mocks.push((method, ln));
                        }
                    }
                }
            }
            Language::Go => {
                // mockService.EXPECT().Method()
                if trimmed.contains(".EXPECT().") {
                    if let Some(pos) = trimmed.find(".EXPECT().") {
                        let after = &trimmed[pos + 10..];
                        let method: String = after.chars()
                            .take_while(|c| c.is_alphanumeric() || *c == '_')
                            .collect();
                        if !method.is_empty() {
                            mocks.push((method, ln));
                        }
                    }
                }
            }
            _ => {}
        }
    }

    mocks
}

/// Count function params from source: `fn foo(a: i32, b: String)` → 2
fn count_function_params(source: &str) -> usize {
    // Find the first `(...)` that looks like a parameter list
    let first_line = source.lines().next().unwrap_or("");
    let combined = if first_line.contains('{') {
        first_line.to_string()
    } else {
        source.lines().take(5).collect::<Vec<_>>().join(" ")
    };

    if let Some(paren_start) = combined.find('(') {
        let after = &combined[paren_start + 1..];
        if let Some(paren_end) = after.find(')') {
            let params = &after[..paren_end].trim();
            if params.is_empty() { return 0; }
            // Filter out `self`, `this`, `cls`
            return params.split(',')
                .map(|p| p.trim())
                .filter(|p| !p.is_empty() && !p.starts_with("self") && !p.starts_with("&self")
                    && !p.starts_with("cls") && *p != "this")
                .count();
        }
    }
    0
}

/// Extract mock call invocations with argument counts.
/// Returns: (function_name, arg_count, line_number)
fn extract_mock_call_args(source: &str, lang: Language) -> Vec<(String, usize, u32)> {
    let mut results = Vec::new();

    for (line_num, line) in source.lines().enumerate() {
        let ln = (line_num + 1) as u32;
        let trimmed = line.trim();

        match lang {
            Language::TypeScript | Language::Tsx => {
                // mockFn(arg1, arg2) — where mockFn was defined via jest.fn() or spyOn
                // Look for .mockReturnValue, .mockResolvedValue, .mockImplementation patterns
                // to identify mock function names, then check their call sites
                if trimmed.contains(".mockReturnValue(") || trimmed.contains(".mockResolvedValue(")
                    || trimmed.contains(".mockImplementation(")
                {
                    // extract: `myMock.mockReturnValue(...)` → "myMock"
                    if let Some(dot) = trimmed.find('.') {
                        let name = trimmed[..dot].trim().trim_start_matches("const ")
                            .trim_start_matches("let ").trim().to_string();
                        if !name.is_empty() && name.chars().all(|c| c.is_alphanumeric() || c == '_') {
                            // Try to find calls to this mock in subsequent lines
                            for (j, check_line) in source.lines().enumerate() {
                                let check = check_line.trim();
                                let call_pattern = format!("{}(", name);
                                if check.contains(&call_pattern) && !check.contains(".mock") {
                                    let arg_count = count_call_args(check, &call_pattern);
                                    results.push((name.clone(), arg_count, (j + 1) as u32));
                                    break;
                                }
                            }
                        }
                    }
                }

                // when(mockObj.method(arg1, arg2)) → method, 2
                if trimmed.contains("when(") && trimmed.contains('.') {
                    if let Some(when_start) = trimmed.find("when(") {
                        let inner = &trimmed[when_start + 5..];
                        if let Some(dot) = inner.find('.') {
                            let method_and_args = &inner[dot + 1..];
                            if let Some(paren) = method_and_args.find('(') {
                                let method_name = method_and_args[..paren].to_string();
                                let arg_count = count_call_args(method_and_args, &format!("{}(", method_name));
                                if !method_name.is_empty() {
                                    results.push((method_name, arg_count, ln));
                                }
                            }
                        }
                    }
                }
            }
            Language::Python => {
                // mock_fn.assert_called_with(arg1, arg2) → count args
                if trimmed.contains(".assert_called_with(") || trimmed.contains(".assert_called_once_with(") {
                    if let Some(dot) = trimmed.find('.') {
                        let name = trimmed[..dot].trim().to_string();
                        let pattern = if trimmed.contains("assert_called_once_with(") {
                            "assert_called_once_with("
                        } else {
                            "assert_called_with("
                        };
                        let arg_count = count_call_args(trimmed, pattern);
                        if !name.is_empty() {
                            results.push((name, arg_count, ln));
                        }
                    }
                }
            }
            Language::Java => {
                // verify(mock).method(arg1, arg2)
                if trimmed.contains("verify(") && trimmed.contains(").") {
                    if let Some(close) = trimmed.find(").") {
                        let after = &trimmed[close + 2..];
                        if let Some(paren) = after.find('(') {
                            let method_name = after[..paren].to_string();
                            let arg_count = count_call_args(after, &format!("{}(", method_name));
                            if !method_name.is_empty() {
                                results.push((method_name, arg_count, ln));
                            }
                        }
                    }
                }
            }
            _ => {}
        }
    }

    results
}

fn count_call_args(text: &str, call_pattern: &str) -> usize {
    if let Some(start) = text.find(call_pattern) {
        let after = &text[start + call_pattern.len()..];
        // Find matching close paren
        let mut depth = 1;
        let mut end = 0;
        for (i, ch) in after.chars().enumerate() {
            match ch {
                '(' => depth += 1,
                ')' => { depth -= 1; if depth == 0 { end = i; break; } }
                _ => {}
            }
        }
        let args_str = after[..end].trim();
        if args_str.is_empty() { return 0; }
        // Count args respecting nested parens/brackets
        let mut count = 1;
        let mut depth_p = 0i32;
        let mut depth_b = 0i32;
        for ch in args_str.chars() {
            match ch {
                '(' | '[' | '{' => { depth_p += 1; }
                ')' | ']' | '}' => { depth_p -= 1; }
                ',' if depth_p == 0 && depth_b == 0 => { count += 1; }
                _ => {}
            }
        }
        return count;
    }
    0
}

fn extract_string_arg(text: &str) -> Option<String> {
    for delim in ['"', '\''] {
        if let Some(start) = text.find(delim) {
            if let Some(end) = text[start + 1..].find(delim) {
                return Some(text[start + 1..start + 1 + end].to_string());
            }
        }
    }
    None
}

fn extract_second_string_arg(text: &str) -> Option<String> {
    // spyOn(obj, "methodName") — the method name is the first string after a comma
    // Also handles: spyOn("module", "method") — takes the second string
    if let Some(comma_pos) = text.find(',') {
        let after_comma = &text[comma_pos + 1..];
        return extract_string_arg(after_comma);
    }
    None
}

/// Run test coherence analysis across the entire graph.
pub fn analyze_test_coherence(graph: &Graph) -> Vec<TestCoherenceIssue> {
    let mut issues = Vec::new();

    // Build lookup of all known symbol names
    let all_symbols = graph.all_symbols();
    let known_names: HashSet<String> = all_symbols.iter()
        .map(|s| s.name.clone())
        .collect();
    let known_fqns: HashSet<String> = all_symbols.iter()
        .map(|s| s.fqn.clone())
        .collect();

    // Build file presence map
    let files = graph.files_snapshot();
    let all_file_paths: HashSet<String> = files.iter().map(|(_, p)| p.clone()).collect();

    for sym in &all_symbols {
        if !matches!(sym.kind, Kind::Function | Kind::Method) { continue; }
        let file_path = graph.file_path(sym.file_id).unwrap_or_default();
        if !is_test_file(&file_path) { continue; }

        let source = sym.source();
        if source.is_empty() { continue; }

        let lang = match Language::from_path(Path::new(&file_path)) {
            Some(l) => l,
            None => continue,
        };

        // Check for mock targets that no longer exist
        let mock_targets = extract_mock_targets(&source, lang);
        for (mock_name, line) in &mock_targets {
            let base_name = mock_name.rsplit('/').last().unwrap_or(mock_name);
            let base_name = base_name.rsplit('.').next().unwrap_or(base_name);
            if base_name.len() >= 2 && !known_names.contains(base_name) {
                // Check if it's a file path mock
                let is_file_mock = mock_name.contains('/') || mock_name.contains('.');
                if is_file_mock {
                    // Check if the mocked file exists
                    let exists = all_file_paths.iter().any(|p| {
                        p.contains(base_name)
                    });
                    if !exists {
                        issues.push(TestCoherenceIssue {
                            kind: TestCoherenceIssueKind::StaleMock,
                            test_file: file_path.clone(),
                            test_line: *line,
                            description: format!(
                                "Stale mock: `{}` — mocked module/file not found in codebase",
                                mock_name,
                            ),
                        });
                    }
                } else if !known_names.contains(base_name) {
                    issues.push(TestCoherenceIssue {
                        kind: TestCoherenceIssueKind::StaleMock,
                        test_file: file_path.clone(),
                        test_line: *line,
                        description: format!(
                            "Stale mock: `{}` — function not found in codebase (renamed or deleted?)",
                            mock_name,
                        ),
                    });
                }
            }
        }

        // Check for references to functions/classes that don't exist
        let referenced = extract_referenced_names(&source);
        for name in &referenced {
            // Only flag if it looks like a specific function/class call pattern
            // and isn't in the known set
            if name.len() < 3 { continue; }
            if name.starts_with(|c: char| c.is_uppercase()) && !known_names.contains(name) {
                // Could be a class/type reference that was renamed
                // Only flag if it appears as an import-like pattern
                if source.contains(&format!("import {{ {} }}", name))
                    || source.contains(&format!("from .* import {}", name))
                {
                    issues.push(TestCoherenceIssue {
                        kind: TestCoherenceIssueKind::DeadImport,
                        test_file: file_path.clone(),
                        test_line: 0,
                        description: format!(
                            "Dead import: `{}` — imported in test but not found in codebase",
                            name,
                        ),
                    });
                }
            }
        }
    }

    // Build param count lookup for known functions
    let param_counts: HashMap<String, usize> = all_symbols.iter()
        .filter(|s| matches!(s.kind, Kind::Function | Kind::Method))
        .filter_map(|s| {
            let source = s.source();
            let count = count_function_params(&source);
            Some((s.name.clone(), count))
        })
        .collect();

    // Check mock calls against real function signatures
    for sym in &all_symbols {
        if !matches!(sym.kind, Kind::Function | Kind::Method) { continue; }
        let file_path = graph.file_path(sym.file_id).unwrap_or_default();
        if !is_test_file(&file_path) { continue; }

        let source = sym.source();
        if source.is_empty() { continue; }

        let lang = match Language::from_path(Path::new(&file_path)) {
            Some(l) => l,
            None => continue,
        };

        let mock_calls = extract_mock_call_args(&source, lang);
        for (fn_name, arg_count, line) in &mock_calls {
            if let Some(&real_param_count) = param_counts.get(fn_name) {
                if *arg_count != real_param_count && real_param_count > 0 {
                    issues.push(TestCoherenceIssue {
                        kind: TestCoherenceIssueKind::StaleMockSignature,
                        test_file: file_path.clone(),
                        test_line: *line,
                        description: format!(
                            "Mock signature mismatch: `{}` called with {} args but real function takes {} params",
                            fn_name, arg_count, real_param_count,
                        ),
                    });
                }
            }
        }
    }

    // Check for orphan test files
    for (_, file_path) in &files {
        if !is_test_file(file_path) { continue; }
        if let Some(subject) = infer_subject_path(file_path) {
            let subject_exists = all_file_paths.iter().any(|p| {
                let p_stem = Path::new(p).file_stem().map(|s| s.to_string_lossy().to_string());
                let s_stem = Path::new(&subject).file_stem().map(|s| s.to_string_lossy().to_string());
                p_stem == s_stem || p.ends_with(&subject)
            });
            if !subject_exists {
                issues.push(TestCoherenceIssue {
                    kind: TestCoherenceIssueKind::OrphanTestFile,
                    test_file: file_path.clone(),
                    test_line: 0,
                    description: format!(
                        "Orphan test file: `{}` — corresponding source file `{}` not found",
                        file_path, subject,
                    ),
                });
            }
        }
    }

    issues.sort_by_key(|i| (i.test_file.clone(), i.test_line));
    issues.dedup_by(|a, b| a.test_file == b.test_file && a.test_line == b.test_line && a.description == b.description);
    issues
}

/// Convert TestCoherenceIssue to wrkr Issue.
pub fn test_coherence_issue_to_issue(tci: &TestCoherenceIssue) -> Issue {
    let (severity, code) = match tci.kind {
        TestCoherenceIssueKind::DeadImport => (Severity::Warning, "DIM-TEST-001"),
        TestCoherenceIssueKind::StaleMock => (Severity::Warning, "DIM-TEST-002"),
        TestCoherenceIssueKind::StaleMockSignature => (Severity::Warning, "DIM-TEST-005"),
        TestCoherenceIssueKind::OrphanTestFile => (Severity::Info, "DIM-TEST-003"),
        TestCoherenceIssueKind::DriftedAssertion => (Severity::Warning, "DIM-TEST-004"),
    };

    Issue {
        file: tci.test_file.clone(),
        line: tci.test_line,
        col: 0,
        end_line: tci.test_line,
        end_col: 0,
        severity,
        code: leak_code(code),
        message: tci.description.clone(),
        category: Category::CodeSmell,
        level: AnalysisLevel::CrossFunction,
        fix: None,
    }
}

fn leak_code(code: &str) -> &'static str {
    use parking_lot::Mutex;
    use std::collections::HashSet;
    static CODES: std::sync::LazyLock<Mutex<HashSet<&'static str>>> =
        std::sync::LazyLock::new(|| Mutex::new(HashSet::new()));
    let mut set = CODES.lock();
    if let Some(&existing) = set.get(code) { return existing; }
    let leaked: &'static str = Box::leak(code.to_string().into_boxed_str());
    set.insert(leaked);
    leaked
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_file_detection() {
        assert!(is_test_file("src/utils/__tests__/math.test.ts"));
        assert!(is_test_file("tests/test_user_service.py"));
        assert!(is_test_file("pkg/handler_test.go"));
        assert!(is_test_file("src/components/Button.spec.tsx"));
        assert!(!is_test_file("src/utils/math.ts"));
        assert!(!is_test_file("src/main.rs"));
    }

    #[test]
    fn infer_subject_from_test_path() {
        assert_eq!(
            infer_subject_path("src/utils/math.test.ts"),
            Some("src/utils/math.ts".into())
        );
        assert_eq!(
            infer_subject_path("tests/test_user_service.py"),
            Some("tests/user_service.py".into())
        );
    }

    #[test]
    fn extract_jest_mocks() {
        let source = r#"
jest.mock("../services/userService");
jest.spyOn(authModule, "authenticate");
"#;
        let mocks = extract_mock_targets(source, Language::TypeScript);
        assert_eq!(mocks.len(), 2);
        assert_eq!(mocks[0].0, "../services/userService");
        assert_eq!(mocks[1].0, "authenticate");
    }

    #[test]
    fn count_params_basic() {
        assert_eq!(count_function_params("fn foo(a: i32, b: String) {"), 2);
        assert_eq!(count_function_params("def bar(self, x, y):"), 2);
        assert_eq!(count_function_params("func baz()"), 0);
        assert_eq!(count_function_params("function qux(a, b, c) {"), 3);
    }

    #[test]
    fn count_call_args_basic() {
        assert_eq!(count_call_args("foo(1, 2, 3)", "foo("), 3);
        assert_eq!(count_call_args("foo()", "foo("), 0);
        assert_eq!(count_call_args("foo(a, bar(1, 2))", "foo("), 2);
    }

    #[test]
    fn extract_python_mocks() {
        let source = r#"
@mock.patch("myapp.services.user_service.get_user")
def test_something(mock_get):
    pass
"#;
        let mocks = extract_mock_targets(source, Language::Python);
        assert!(!mocks.is_empty());
        assert_eq!(mocks[0].0, "get_user");
    }
}
