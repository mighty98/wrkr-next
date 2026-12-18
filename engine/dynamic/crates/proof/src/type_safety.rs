//! Type Safety Gap Detection — finds `any` usage in TypeScript, untyped parameters,
//! unsafe casts, and type assertion abuse.

use wrkr_core::graph::Graph;
use wrkr_core::issue::{AnalysisLevel, Category, Issue, Severity};
use wrkr_core::symbol::Kind;
use wrkr_parser::Language;
use std::path::Path;

#[derive(Debug, Clone)]
pub struct TypeSafetyIssue {
    pub kind: TypeSafetyIssueKind,
    pub file_path: String,
    pub line: u32,
    pub description: String,
}

#[derive(Debug, Clone, PartialEq)]
pub enum TypeSafetyIssueKind {
    ExplicitAny,
    ImplicitAny,
    UnsafeCast,
    TypeAssertionAbuse,
    UntypedParameter,
    NonNullAssertion,
    UnsafeBlock,
}

pub fn analyze_type_safety(graph: &Graph) -> Vec<TypeSafetyIssue> {
    let mut issues = Vec::new();

    for sym in graph.all_symbols() {
        if !matches!(sym.kind, Kind::Function | Kind::Method | Kind::Class) { continue; }
        let source = sym.source();
        if source.is_empty() { continue; }
        let file_path = graph.file_path(sym.file_id).unwrap_or_default();
        let lang = match Language::from_path(Path::new(&file_path)) {
            Some(l) => l,
            None => continue,
        };

        let fn_issues = check_type_safety(&source, lang, &file_path, sym.start);
        issues.extend(fn_issues);
    }

    issues.sort_by_key(|i| (i.file_path.clone(), i.line));
    issues.dedup_by(|a, b| a.file_path == b.file_path && a.line == b.line && a.description == b.description);
    issues
}

fn check_type_safety(source: &str, lang: Language, file_path: &str, base_line: u32) -> Vec<TypeSafetyIssue> {
    let mut issues = Vec::new();

    for (line_num, line) in source.lines().enumerate() {
        let ln = base_line + line_num as u32;
        let trimmed = line.trim();

        if trimmed.starts_with("//") || trimmed.starts_with("/*") || trimmed.starts_with('#') {
            continue;
        }

        match lang {
            Language::TypeScript | Language::Tsx => {
                // Explicit `any`
                if contains_any_type(trimmed) {
                    issues.push(TypeSafetyIssue {
                        kind: TypeSafetyIssueKind::ExplicitAny,
                        file_path: file_path.to_string(),
                        line: ln,
                        description: "Explicit `any` type — defeats TypeScript's type checking".to_string(),
                    });
                }

                // Type assertion: `as any`, `as unknown as X`
                if trimmed.contains("as any") {
                    issues.push(TypeSafetyIssue {
                        kind: TypeSafetyIssueKind::UnsafeCast,
                        file_path: file_path.to_string(),
                        line: ln,
                        description: "`as any` cast — bypasses all type safety".to_string(),
                    });
                }
                if trimmed.contains("as unknown as ") {
                    issues.push(TypeSafetyIssue {
                        kind: TypeSafetyIssueKind::TypeAssertionAbuse,
                        file_path: file_path.to_string(),
                        line: ln,
                        description: "Double assertion `as unknown as X` — likely masking a type incompatibility".to_string(),
                    });
                }

                // @ts-ignore / @ts-expect-error without explanation
                if trimmed.contains("@ts-ignore") {
                    issues.push(TypeSafetyIssue {
                        kind: TypeSafetyIssueKind::UnsafeCast,
                        file_path: file_path.to_string(),
                        line: ln,
                        description: "`@ts-ignore` suppresses type errors — prefer `@ts-expect-error` with explanation".to_string(),
                    });
                }
            }

            Language::Python => {
                // type: ignore without code
                if trimmed.contains("# type: ignore") && !trimmed.contains("# type: ignore[") {
                    issues.push(TypeSafetyIssue {
                        kind: TypeSafetyIssueKind::UnsafeCast,
                        file_path: file_path.to_string(),
                        line: ln,
                        description: "Blanket `# type: ignore` — specify the error code to suppress".to_string(),
                    });
                }

                // Any type
                if trimmed.contains(": Any") || trimmed.contains("-> Any") {
                    issues.push(TypeSafetyIssue {
                        kind: TypeSafetyIssueKind::ExplicitAny,
                        file_path: file_path.to_string(),
                        line: ln,
                        description: "Explicit `Any` type — consider using a specific type or generic".to_string(),
                    });
                }
            }

            Language::Rust => {
                // unsafe block
                if trimmed.starts_with("unsafe ") || trimmed.starts_with("unsafe{") {
                    issues.push(TypeSafetyIssue {
                        kind: TypeSafetyIssueKind::UnsafeBlock,
                        file_path: file_path.to_string(),
                        line: ln,
                        description: "`unsafe` block — verify memory safety invariants are upheld".to_string(),
                    });
                }

                // as *const / *mut — raw pointer cast
                if trimmed.contains("as *const") || trimmed.contains("as *mut") {
                    issues.push(TypeSafetyIssue {
                        kind: TypeSafetyIssueKind::UnsafeCast,
                        file_path: file_path.to_string(),
                        line: ln,
                        description: "Raw pointer cast — ensure safety invariants are maintained".to_string(),
                    });
                }

                // transmute
                if trimmed.contains("transmute") && !trimmed.starts_with("//") {
                    issues.push(TypeSafetyIssue {
                        kind: TypeSafetyIssueKind::UnsafeCast,
                        file_path: file_path.to_string(),
                        line: ln,
                        description: "`transmute` — extremely unsafe, verify layout compatibility".to_string(),
                    });
                }
            }

            Language::Java => {
                // Raw types
                if trimmed.contains("(Object)") || trimmed.contains("(Object ") {
                    issues.push(TypeSafetyIssue {
                        kind: TypeSafetyIssueKind::UnsafeCast,
                        file_path: file_path.to_string(),
                        line: ln,
                        description: "Cast to `Object` — loses type information".to_string(),
                    });
                }

                // @SuppressWarnings("unchecked")
                if trimmed.contains("@SuppressWarnings") && trimmed.contains("unchecked") {
                    issues.push(TypeSafetyIssue {
                        kind: TypeSafetyIssueKind::UnsafeCast,
                        file_path: file_path.to_string(),
                        line: ln,
                        description: "`@SuppressWarnings(\"unchecked\")` — suppressing generic type checks".to_string(),
                    });
                }
            }

            Language::Go => {
                // interface{} / any (Go 1.18+)
                if trimmed.contains("interface{}") || (trimmed.contains(" any") && trimmed.contains("func ")) {
                    issues.push(TypeSafetyIssue {
                        kind: TypeSafetyIssueKind::ExplicitAny,
                        file_path: file_path.to_string(),
                        line: ln,
                        description: "`interface{}`/`any` parameter — consider using generics or a specific interface".to_string(),
                    });
                }

                // Type assertion without ok check
                if trimmed.contains(".(") && !trimmed.contains(", ok") && !trimmed.contains(",ok") {
                    if !trimmed.contains("switch") {
                        issues.push(TypeSafetyIssue {
                            kind: TypeSafetyIssueKind::UnsafeCast,
                            file_path: file_path.to_string(),
                            line: ln,
                            description: "Type assertion without `ok` check — will panic on wrong type".to_string(),
                        });
                    }
                }
            }

            _ => {}
        }
    }

    issues
}

/// Check if a line contains `: any` type annotation (not inside a string).
fn contains_any_type(line: &str) -> bool {
    let patterns = [": any", ": any;", ": any,", ": any)", ": any>",
        ": any[]", "<any>", "<any,", "Array<any>"];
    for pat in &patterns {
        if let Some(pos) = line.find(pat) {
            // Make sure it's not in a string
            let before = &line[..pos];
            let single_quotes = before.chars().filter(|&c| c == '\'').count();
            let double_quotes = before.chars().filter(|&c| c == '"').count();
            if single_quotes % 2 == 0 && double_quotes % 2 == 0 {
                return true;
            }
        }
    }
    false
}

pub fn type_safety_issue_to_issue(tsi: &TypeSafetyIssue) -> Issue {
    let (severity, code) = match tsi.kind {
        TypeSafetyIssueKind::ExplicitAny => (Severity::Warning, "DIM-TS-001"),
        TypeSafetyIssueKind::ImplicitAny => (Severity::Warning, "DIM-TS-002"),
        TypeSafetyIssueKind::UnsafeCast => (Severity::Warning, "DIM-TS-003"),
        TypeSafetyIssueKind::TypeAssertionAbuse => (Severity::Warning, "DIM-TS-004"),
        TypeSafetyIssueKind::UntypedParameter => (Severity::Info, "DIM-TS-005"),
        TypeSafetyIssueKind::NonNullAssertion => (Severity::Info, "DIM-TS-006"),
        TypeSafetyIssueKind::UnsafeBlock => (Severity::Info, "DIM-TS-007"),
    };

    Issue {
        file: tsi.file_path.clone(),
        line: tsi.line,
        col: 0,
        end_line: tsi.line,
        end_col: 0,
        severity,
        code: leak_code(code),
        message: tsi.description.clone(),
        category: Category::TypeSafety,
        level: AnalysisLevel::AstPattern,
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
    fn detect_ts_any() {
        let source = "function process(data: any) { return data.value; }";
        let issues = check_type_safety(source, Language::TypeScript, "app.ts", 1);
        assert!(issues.iter().any(|i| i.kind == TypeSafetyIssueKind::ExplicitAny),
            "should detect `any`: {:?}", issues);
    }

    #[test]
    fn detect_as_any() {
        let source = "const x = value as any;";
        let issues = check_type_safety(source, Language::TypeScript, "app.ts", 1);
        assert!(issues.iter().any(|i| i.kind == TypeSafetyIssueKind::UnsafeCast),
            "should detect `as any`: {:?}", issues);
    }

    #[test]
    fn detect_rust_unsafe() {
        let source = "unsafe { ptr::read(addr) }";
        let issues = check_type_safety(source, Language::Rust, "lib.rs", 1);
        assert!(issues.iter().any(|i| i.kind == TypeSafetyIssueKind::UnsafeBlock),
            "should detect unsafe block: {:?}", issues);
    }

    #[test]
    fn detect_go_unchecked_assertion() {
        let source = "val := data.(string)";
        let issues = check_type_safety(source, Language::Go, "main.go", 1);
        assert!(issues.iter().any(|i| i.kind == TypeSafetyIssueKind::UnsafeCast),
            "should detect unchecked assertion: {:?}", issues);
    }
}
