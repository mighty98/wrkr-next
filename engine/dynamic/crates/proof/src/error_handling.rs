//! Error Handling Completeness — detects unchecked errors, empty catch blocks,
//! swallowed exceptions, and missing error propagation across all languages.

use wrkr_core::graph::Graph;
use wrkr_core::issue::{AnalysisLevel, Category, Issue, Severity};
use wrkr_core::symbol::Kind;
use wrkr_parser::Language;
use std::path::Path;

#[derive(Debug, Clone)]
pub struct ErrorHandlingIssue {
    pub kind: ErrorHandlingIssueKind,
    pub file_path: String,
    pub line: u32,
    pub description: String,
}

#[derive(Debug, Clone, PartialEq)]
pub enum ErrorHandlingIssueKind {
    EmptyCatch,
    SwallowedException,
    UncheckedUnwrap,
    UncheckedForceUnwrap,
    IgnoredError,
    TodoPanic,
    BareExcept,
    MissingErrorReturn,
}

/// Analyze error handling across all functions.
pub fn analyze_error_handling(graph: &Graph) -> Vec<ErrorHandlingIssue> {
    let mut issues = Vec::new();

    for sym in graph.all_symbols() {
        if !matches!(sym.kind, Kind::Function | Kind::Method) { continue; }
        let source = sym.source();
        if source.is_empty() { continue; }
        let file_path = graph.file_path(sym.file_id).unwrap_or_default();
        let lang = match Language::from_path(Path::new(&file_path)) {
            Some(l) => l,
            None => continue,
        };

        let fn_issues = check_error_handling(&source, lang, &file_path, sym.start);
        issues.extend(fn_issues);
    }

    issues.sort_by_key(|i| (i.file_path.clone(), i.line));
    issues.dedup_by(|a, b| a.file_path == b.file_path && a.line == b.line && a.description == b.description);
    issues
}

fn check_error_handling(source: &str, lang: Language, file_path: &str, base_line: u32) -> Vec<ErrorHandlingIssue> {
    let mut issues = Vec::new();

    for (line_num, line) in source.lines().enumerate() {
        let ln = base_line + line_num as u32;
        let trimmed = line.trim();

        if trimmed.starts_with("//") || trimmed.starts_with('#') || trimmed.starts_with("/*") {
            continue;
        }

        match lang {
            Language::Rust => {
                // .unwrap() without context
                if trimmed.contains(".unwrap()") && !trimmed.contains("test") && !file_path.contains("test") {
                    // Check if it's in a test context
                    if !trimmed.contains("// ok:") && !trimmed.contains("// safe:") {
                        issues.push(ErrorHandlingIssue {
                            kind: ErrorHandlingIssueKind::UncheckedUnwrap,
                            file_path: file_path.to_string(),
                            line: ln,
                            description: format!(
                                "Unchecked `.unwrap()` — use `.expect(\"msg\")`, `?`, or handle the error explicitly"
                            ),
                        });
                    }
                }

                // todo!() / unimplemented!() in non-test code
                if (trimmed.contains("todo!()") || trimmed.contains("unimplemented!()"))
                    && !file_path.contains("test")
                {
                    issues.push(ErrorHandlingIssue {
                        kind: ErrorHandlingIssueKind::TodoPanic,
                        file_path: file_path.to_string(),
                        line: ln,
                        description: "Panic macro (`todo!`/`unimplemented!`) in production code".to_string(),
                    });
                }

                // Ignored Result: `let _ = fallible_fn()`
                if trimmed.starts_with("let _ =") || trimmed.starts_with("let _:") {
                    let rhs = trimmed.split('=').nth(1).unwrap_or("");
                    if rhs.contains('(') && !rhs.contains("drop(") {
                        issues.push(ErrorHandlingIssue {
                            kind: ErrorHandlingIssueKind::IgnoredError,
                            file_path: file_path.to_string(),
                            line: ln,
                            description: "Ignored Result/Option — error from function call is silently discarded".to_string(),
                        });
                    }
                }
            }

            Language::TypeScript | Language::Tsx => {
                check_js_ts_errors(trimmed, file_path, ln, &mut issues, source, line_num);
            }

            Language::Python => {
                // bare except:
                if trimmed == "except:" || trimmed == "except Exception:" {
                    issues.push(ErrorHandlingIssue {
                        kind: ErrorHandlingIssueKind::BareExcept,
                        file_path: file_path.to_string(),
                        line: ln,
                        description: "Bare `except:` catches all exceptions including KeyboardInterrupt and SystemExit".to_string(),
                    });
                }

                // except ... pass (swallowed)
                if trimmed == "pass" {
                    let prev = if line_num > 0 {
                        source.lines().nth(line_num - 1).unwrap_or("").trim()
                    } else { "" };
                    if prev.starts_with("except") {
                        issues.push(ErrorHandlingIssue {
                            kind: ErrorHandlingIssueKind::SwallowedException,
                            file_path: file_path.to_string(),
                            line: ln,
                            description: "Swallowed exception — `except: pass` silently ignores errors".to_string(),
                        });
                    }
                }
            }

            Language::Go => {
                // err ignored: `result, _ := fallibleFunc()`
                if trimmed.contains(", _ :=") || trimmed.contains(", _ =") {
                    issues.push(ErrorHandlingIssue {
                        kind: ErrorHandlingIssueKind::IgnoredError,
                        file_path: file_path.to_string(),
                        line: ln,
                        description: "Ignored error — second return value (error) discarded with `_`".to_string(),
                    });
                }

                // panic in non-test code
                if trimmed.contains("panic(") && !file_path.contains("test") {
                    issues.push(ErrorHandlingIssue {
                        kind: ErrorHandlingIssueKind::TodoPanic,
                        file_path: file_path.to_string(),
                        line: ln,
                        description: "`panic()` in production code — should return error instead".to_string(),
                    });
                }
            }

            Language::Java => {
                // empty catch block
                if trimmed.starts_with("catch") || trimmed.starts_with("} catch") {
                    let next_meaningful = find_next_meaningful_line(source, line_num);
                    if next_meaningful.is_empty() || next_meaningful == "}" {
                        issues.push(ErrorHandlingIssue {
                            kind: ErrorHandlingIssueKind::EmptyCatch,
                            file_path: file_path.to_string(),
                            line: ln,
                            description: "Empty catch block — exception is silently swallowed".to_string(),
                        });
                    }
                }

                // catch (Exception e) — too broad
                if trimmed.contains("catch (Exception ") || trimmed.contains("catch (Throwable ") {
                    issues.push(ErrorHandlingIssue {
                        kind: ErrorHandlingIssueKind::BareExcept,
                        file_path: file_path.to_string(),
                        line: ln,
                        description: "Overly broad catch — catching `Exception`/`Throwable` hides specific errors".to_string(),
                    });
                }
            }

            _ => {}
        }
    }

    issues
}

fn check_js_ts_errors(
    trimmed: &str,
    file_path: &str,
    ln: u32,
    issues: &mut Vec<ErrorHandlingIssue>,
    source: &str,
    line_num: usize,
) {
    // empty catch
    if trimmed.starts_with("catch") || trimmed.starts_with("} catch") {
        let next = find_next_meaningful_line(source, line_num);
        if next.is_empty() || next == "}" {
            issues.push(ErrorHandlingIssue {
                kind: ErrorHandlingIssueKind::EmptyCatch,
                file_path: file_path.to_string(),
                line: ln,
                description: "Empty catch block — errors are silently swallowed".to_string(),
            });
        }
    }

    // catch with only console.log (swallowed)
    if trimmed.starts_with("catch") || trimmed.starts_with("} catch") {
        let next = find_next_meaningful_line(source, line_num);
        if next.starts_with("console.") && !next.contains("throw") {
            let after_next = find_next_meaningful_line(source, line_num + 1);
            if after_next == "}" || after_next.is_empty() {
                issues.push(ErrorHandlingIssue {
                    kind: ErrorHandlingIssueKind::SwallowedException,
                    file_path: file_path.to_string(),
                    line: ln,
                    description: "Swallowed exception — catch block only logs, doesn't re-throw or handle".to_string(),
                });
            }
        }
    }

    // Force unwrap: value!  (TS non-null assertion)
    if trimmed.contains("!.") || trimmed.contains("!)") {
        // Filter out !== and !=
        let without_neq = trimmed.replace("!==", "").replace("!=", "");
        if without_neq.contains("!.") || without_neq.contains("!)")  {
            issues.push(ErrorHandlingIssue {
                kind: ErrorHandlingIssueKind::UncheckedForceUnwrap,
                file_path: file_path.to_string(),
                line: ln,
                description: "Non-null assertion `!` — may throw at runtime if value is null/undefined".to_string(),
            });
        }
    }

    // .catch(() => {}) — empty catch callback
    if trimmed.contains(".catch(() => {})") || trimmed.contains(".catch(()=>{})") 
        || trimmed.contains(".catch(function() {})") 
    {
        issues.push(ErrorHandlingIssue {
            kind: ErrorHandlingIssueKind::SwallowedException,
            file_path: file_path.to_string(),
            line: ln,
            description: "Swallowed promise rejection — `.catch(() => {})` silently ignores errors".to_string(),
        });
    }
}

fn find_next_meaningful_line(source: &str, after_line: usize) -> String {
    for (i, line) in source.lines().enumerate() {
        if i <= after_line { continue; }
        let trimmed = line.trim();
        if !trimmed.is_empty() && !trimmed.starts_with("//") && !trimmed.starts_with('#') {
            return trimmed.to_string();
        }
    }
    String::new()
}

pub fn error_handling_issue_to_issue(ehi: &ErrorHandlingIssue) -> Issue {
    let (severity, code) = match ehi.kind {
        ErrorHandlingIssueKind::EmptyCatch => (Severity::Warning, "DIM-EH-001"),
        ErrorHandlingIssueKind::SwallowedException => (Severity::Warning, "DIM-EH-002"),
        ErrorHandlingIssueKind::UncheckedUnwrap => (Severity::Warning, "DIM-EH-003"),
        ErrorHandlingIssueKind::UncheckedForceUnwrap => (Severity::Info, "DIM-EH-004"),
        ErrorHandlingIssueKind::IgnoredError => (Severity::Warning, "DIM-EH-005"),
        ErrorHandlingIssueKind::TodoPanic => (Severity::Error, "DIM-EH-006"),
        ErrorHandlingIssueKind::BareExcept => (Severity::Warning, "DIM-EH-007"),
        ErrorHandlingIssueKind::MissingErrorReturn => (Severity::Warning, "DIM-EH-008"),
    };

    Issue {
        file: ehi.file_path.clone(),
        line: ehi.line,
        col: 0,
        end_line: ehi.line,
        end_col: 0,
        severity,
        code: leak_code(code),
        message: ehi.description.clone(),
        category: Category::ErrorHandling,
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
    fn detect_rust_unwrap() {
        let source = r#"
fn load_config() -> Config {
    let data = std::fs::read_to_string("config.toml").unwrap();
    toml::from_str(&data).unwrap()
}
"#;
        let issues = check_error_handling(source, Language::Rust, "src/config.rs", 1);
        assert!(issues.iter().any(|i| i.kind == ErrorHandlingIssueKind::UncheckedUnwrap),
            "should detect .unwrap(): {:?}", issues);
    }

    #[test]
    fn detect_python_bare_except() {
        let source = r#"
def risky():
    try:
        do_thing()
    except:
        pass
"#;
        let issues = check_error_handling(source, Language::Python, "app.py", 1);
        assert!(issues.iter().any(|i| i.kind == ErrorHandlingIssueKind::BareExcept),
            "should detect bare except: {:?}", issues);
    }

    #[test]
    fn detect_go_ignored_error() {
        let source = r#"
func process() {
    result, _ := riskyCall()
    fmt.Println(result)
}
"#;
        let issues = check_error_handling(source, Language::Go, "main.go", 1);
        assert!(issues.iter().any(|i| i.kind == ErrorHandlingIssueKind::IgnoredError),
            "should detect ignored error: {:?}", issues);
    }

    #[test]
    fn detect_ts_empty_catch() {
        let source = "try {\n  await fetch();\n} catch (e) {\n}";
        let issues = check_error_handling(source, Language::TypeScript, "app.ts", 1);
        assert!(issues.iter().any(|i| i.kind == ErrorHandlingIssueKind::EmptyCatch),
            "should detect empty catch: {:?}", issues);
    }

    #[test]
    fn detect_swallowed_promise() {
        let source = "fetch('/api').catch(() => {});";
        let issues = check_error_handling(source, Language::TypeScript, "app.ts", 1);
        assert!(issues.iter().any(|i| i.kind == ErrorHandlingIssueKind::SwallowedException),
            "should detect swallowed promise: {:?}", issues);
    }
}
