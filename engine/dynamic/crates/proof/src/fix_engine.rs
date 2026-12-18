//! General-purpose fix generation engine.
//!
//! Unlike autofix.rs (contract violations only), this module generates
//! fixes for all issue categories: security, bugs, code smells, etc.

use wrkr_core::issue::{Issue, IssueFix, FixPatch, Category, Severity};
use wrkr_parser::Language;
use std::path::Path;

/// Generate a fix for an issue based on its category, code, and surrounding source.
pub fn generate_fix(issue: &Issue, source: &str, lang: Language) -> Option<IssueFix> {
    let lines: Vec<&str> = source.lines().collect();
    let line_idx = issue.line.saturating_sub(1) as usize;
    if line_idx >= lines.len() { return None; }

    let line_text = lines[line_idx];

    match (issue.category, issue.code) {
        // Security: hardcoded secrets
        (Category::SecretLeak, _) | (Category::Security, "DIM701") => {
            fix_hardcoded_secret(issue, line_text, lang)
        }
        // Security: SQL injection
        (Category::Security, code) if code.contains("089") || code.contains("sqli") || issue.message.to_lowercase().contains("sql injection") => {
            fix_sql_injection(issue, line_text, lang)
        }
        // Security: XSS
        (Category::Security, code) if code.contains("079") || issue.message.to_lowercase().contains("xss") || issue.message.to_lowercase().contains("cross-site") => {
            fix_xss(issue, line_text, lang)
        }
        // Security: Command injection
        (Category::Security, code) if code.contains("078") || issue.message.to_lowercase().contains("command injection") => {
            fix_command_injection(issue, line_text, lang)
        }
        // Security: Path traversal
        (Category::Security, code) if code.contains("022") || issue.message.to_lowercase().contains("path traversal") => {
            fix_path_traversal(issue, line_text, lang)
        }
        // Bug: null/undefined dereference
        (Category::Bug, _) if issue.message.to_lowercase().contains("null") || issue.message.to_lowercase().contains("unwrap") => {
            fix_null_deref(issue, line_text, lang)
        }
        // ErrorHandling: empty catch/except
        (Category::ErrorHandling, _) if issue.message.to_lowercase().contains("empty") || issue.message.to_lowercase().contains("swallow") => {
            fix_empty_catch(issue, line_text, lines.get(line_idx + 1).copied(), lang)
        }
        // Performance: N+1 queries, unnecessary clones
        (Category::Performance, _) if issue.message.to_lowercase().contains("clone") => {
            fix_unnecessary_clone(issue, line_text, lang)
        }
        // ResourceLeak: unclosed resources
        (Category::ResourceLeak, _) => {
            fix_resource_leak(issue, line_text, lang)
        }
        // DeadCode
        (Category::DeadCode, _) => {
            Some(IssueFix {
                description: "Remove dead code".to_string(),
                patch: FixPatch {
                    file: issue.file.clone(),
                    line: issue.line,
                    old_text: line_text.to_string(),
                    new_text: String::new(),
                },
                confidence: 0.7,
                verified: false,
            })
        }
        // DependencyVuln
        (Category::DependencyVuln, _) => {
            fix_dependency_vuln(issue)
        }
        _ => None,
    }
}

fn fix_hardcoded_secret(issue: &Issue, line: &str, lang: Language) -> Option<IssueFix> {
    let env_var = extract_likely_env_name(line);
    let replacement = match lang {
        Language::Rust => format!("std::env::var(\"{}\").expect(\"{} not set\")", env_var, env_var),
        Language::Python => format!("os.environ[\"{}\"]", env_var),
        Language::TypeScript | Language::Tsx => {
            format!("process.env.{}", env_var)
        }
        Language::Go => format!("os.Getenv(\"{}\")", env_var),
        Language::Java => format!("System.getenv(\"{}\")", env_var),
        _ => return None,
    };

    let old = line.to_string();
    let new = if let Some(eq_pos) = line.find('=') {
        let prefix = &line[..=eq_pos];
        format!("{} {}", prefix.trim(), replacement)
    } else {
        line.replace(
            &extract_string_literal(line).unwrap_or_default(),
            &replacement,
        )
    };

    Some(IssueFix {
        description: format!("Replace hardcoded secret with environment variable `{}`", env_var),
        patch: FixPatch { file: issue.file.clone(), line: issue.line, old_text: old, new_text: new },
        confidence: 0.85,
        verified: false,
    })
}

fn fix_sql_injection(issue: &Issue, line: &str, lang: Language) -> Option<IssueFix> {
    let desc = match lang {
        Language::Python => "Use parameterized query with %s placeholders",
        Language::TypeScript | Language::Tsx => "Use parameterized query with $1 placeholders",
        Language::Rust => "Use query builder or bind parameters",
        Language::Go => "Use prepared statement with ? placeholders",
        Language::Java => "Use PreparedStatement with ? placeholders",
        _ => return None,
    };

    let new_line = match lang {
        Language::Python => {
            if line.contains("f\"") || line.contains("f'") || line.contains(".format(") {
                line.replace("f\"", "\"").replace("f'", "'")
                    .replace(".format(", " # TODO: use cursor.execute(sql, params) instead of .format(")
            } else {
                return None;
            }
        }
        Language::TypeScript | Language::Tsx => {
            if line.contains('`') && line.contains("${") {
                format!("{}  // TODO: use parameterized query instead of template literal", line.trim())
            } else {
                return None;
            }
        }
        _ => return None,
    };

    Some(IssueFix {
        description: desc.to_string(),
        patch: FixPatch { file: issue.file.clone(), line: issue.line, old_text: line.to_string(), new_text: new_line },
        confidence: 0.7,
        verified: false,
    })
}

fn fix_xss(issue: &Issue, line: &str, lang: Language) -> Option<IssueFix> {
    let (new_line, desc) = match lang {
        Language::TypeScript | Language::Tsx => {
            if line.contains("innerHTML") {
                (line.replace("innerHTML", "textContent"), "Replace innerHTML with textContent to prevent XSS".to_string())
            } else if line.contains("dangerouslySetInnerHTML") {
                (format!("{}  // WARNING: sanitize input with DOMPurify before dangerouslySetInnerHTML", line.trim()),
                 "Sanitize HTML before rendering with dangerouslySetInnerHTML".to_string())
            } else {
                return None;
            }
        }
        Language::Python => {
            if line.contains("mark_safe") || line.contains("|safe") {
                (line.replace("mark_safe(", "escape(").replace("|safe", "|escape"),
                 "Replace mark_safe/|safe with escape to prevent XSS".to_string())
            } else {
                return None;
            }
        }
        _ => return None,
    };

    Some(IssueFix {
        description: desc,
        patch: FixPatch { file: issue.file.clone(), line: issue.line, old_text: line.to_string(), new_text: new_line },
        confidence: 0.8,
        verified: false,
    })
}

fn fix_command_injection(issue: &Issue, line: &str, lang: Language) -> Option<IssueFix> {
    let (new_line, desc) = match lang {
        Language::Python => {
            if line.contains("os.system(") || line.contains("os.popen(") {
                (line.replace("os.system(", "subprocess.run(shlex.split(").replace("os.popen(", "subprocess.run(shlex.split("),
                 "Use subprocess with shlex.split() instead of os.system/popen".to_string())
            } else {
                return None;
            }
        }
        Language::Rust => {
            if line.contains("Command::new(\"sh\")") || line.contains("Command::new(\"bash\")") {
                (format!("{}  // TODO: use Command::new() with explicit args instead of shell", line.trim()),
                 "Avoid shell execution; use Command::new with explicit arguments".to_string())
            } else {
                return None;
            }
        }
        _ => return None,
    };

    Some(IssueFix {
        description: desc,
        patch: FixPatch { file: issue.file.clone(), line: issue.line, old_text: line.to_string(), new_text: new_line },
        confidence: 0.75,
        verified: false,
    })
}

fn fix_path_traversal(issue: &Issue, line: &str, lang: Language) -> Option<IssueFix> {
    let (new_line, desc) = match lang {
        Language::Python => {
            (format!("    _path = os.path.realpath({}); assert _path.startswith(BASE_DIR)  # path traversal guard\n{}",
                     extract_var_name(line).unwrap_or("path"),
                     line),
             "Add realpath + prefix check to prevent path traversal".to_string())
        }
        Language::Rust => {
            (format!("    let canonical = std::fs::canonicalize(&path).map_err(|_| \"invalid path\")?;\n    if !canonical.starts_with(&root) {{ return Err(\"path traversal\".into()); }}\n{}",
                     line),
             "Add canonicalize + starts_with check to prevent path traversal".to_string())
        }
        _ => return None,
    };

    Some(IssueFix {
        description: desc,
        patch: FixPatch { file: issue.file.clone(), line: issue.line, old_text: line.to_string(), new_text: new_line },
        confidence: 0.8,
        verified: false,
    })
}

fn fix_null_deref(issue: &Issue, line: &str, lang: Language) -> Option<IssueFix> {
    let (new_line, desc) = match lang {
        Language::Rust => {
            if line.contains(".unwrap()") {
                (line.replace(".unwrap()", ".unwrap_or_default()"),
                 "Replace .unwrap() with .unwrap_or_default() to prevent panic".to_string())
            } else if line.contains(".expect(") {
                let re = regex::Regex::new(r"\.expect\([^)]*\)").ok()?;
                (re.replace(line, ".unwrap_or_default()").to_string(),
                 "Replace .expect() with .unwrap_or_default() to prevent panic".to_string())
            } else {
                return None;
            }
        }
        Language::TypeScript | Language::Tsx => {
            if line.contains('.') && !line.contains("?.") {
                let dotpos = line.rfind('.').unwrap();
                let mut new = line.to_string();
                new.insert(dotpos, '?');
                (new, "Add optional chaining (?.) to prevent null dereference".to_string())
            } else {
                return None;
            }
        }
        Language::Python => {
            (format!("    if {} is None:\n        raise ValueError(\"unexpected None\")\n{}",
                     extract_var_name(line).unwrap_or("value"), line),
             "Add None check before access".to_string())
        }
        _ => return None,
    };

    Some(IssueFix {
        description: desc,
        patch: FixPatch { file: issue.file.clone(), line: issue.line, old_text: line.to_string(), new_text: new_line },
        confidence: 0.75,
        verified: false,
    })
}

fn fix_empty_catch(issue: &Issue, line: &str, next_line: Option<&str>, lang: Language) -> Option<IssueFix> {
    let handler = match lang {
        Language::TypeScript | Language::Tsx => "console.error(e);",
        Language::Python => "    logging.exception(\"Unexpected error\")",
        Language::Rust => "tracing::error!(err = %e, \"unexpected error\");",
        Language::Java => "    log.error(\"Unexpected error\", e);",
        _ => return None,
    };

    let is_empty = next_line.map_or(true, |nl| nl.trim().is_empty() || nl.trim() == "}" || nl.trim() == "pass");
    if !is_empty { return None; }

    Some(IssueFix {
        description: "Add error logging to empty catch block".to_string(),
        patch: FixPatch {
            file: issue.file.clone(),
            line: issue.line,
            old_text: line.to_string(),
            new_text: format!("{}\n    {}", line, handler),
        },
        confidence: 0.9,
        verified: false,
    })
}

fn fix_unnecessary_clone(issue: &Issue, line: &str, lang: Language) -> Option<IssueFix> {
    if lang != Language::Rust { return None; }
    if !line.contains(".clone()") { return None; }

    Some(IssueFix {
        description: "Remove unnecessary .clone() — use a reference instead".to_string(),
        patch: FixPatch {
            file: issue.file.clone(),
            line: issue.line,
            old_text: line.to_string(),
            new_text: line.replace(".clone()", ""),
        },
        confidence: 0.5,
        verified: false,
    })
}

fn fix_resource_leak(issue: &Issue, line: &str, lang: Language) -> Option<IssueFix> {
    let desc = match lang {
        Language::Python => "Use context manager (with statement) to ensure resource cleanup",
        Language::Rust => "Use Drop guard or scope-based cleanup",
        Language::Go => "Add defer statement for cleanup",
        Language::Java => "Use try-with-resources for automatic cleanup",
        _ => return None,
    };

    Some(IssueFix {
        description: desc.to_string(),
        patch: FixPatch {
            file: issue.file.clone(),
            line: issue.line,
            old_text: line.to_string(),
            new_text: format!("{}  // TODO: wrap in resource guard", line),
        },
        confidence: 0.6,
        verified: false,
    })
}

fn fix_dependency_vuln(issue: &Issue) -> Option<IssueFix> {
    let msg = &issue.message;
    if let Some(pkg_start) = msg.find('`').or_else(|| msg.find('\"')) {
        let rest = &msg[pkg_start + 1..];
        if let Some(pkg_end) = rest.find('`').or_else(|| rest.find('\"')) {
            let _pkg = &rest[..pkg_end];
            return Some(IssueFix {
                description: "Update vulnerable dependency to latest patched version".to_string(),
                patch: FixPatch {
                    file: issue.file.clone(),
                    line: issue.line,
                    old_text: String::new(),
                    new_text: String::new(),
                },
                confidence: 0.6,
                verified: false,
            });
        }
    }
    None
}

fn extract_likely_env_name(line: &str) -> String {
    let lower = line.to_lowercase();
    if lower.contains("api_key") || lower.contains("apikey") { return "API_KEY".to_string(); }
    if lower.contains("secret") { return "SECRET_KEY".to_string(); }
    if lower.contains("password") || lower.contains("passwd") { return "DB_PASSWORD".to_string(); }
    if lower.contains("token") { return "AUTH_TOKEN".to_string(); }
    if lower.contains("database_url") || lower.contains("db_url") { return "DATABASE_URL".to_string(); }
    "SECRET_VALUE".to_string()
}

fn extract_string_literal(line: &str) -> Option<String> {
    let quote_chars = ['\"', '\''];
    for &q in &quote_chars {
        if let Some(start) = line.find(q) {
            if let Some(end) = line[start + 1..].find(q) {
                return Some(line[start..=start + 1 + end].to_string());
            }
        }
    }
    None
}

fn extract_var_name(line: &str) -> Option<&str> {
    line.split_whitespace()
        .find(|w| w.chars().all(|c| c.is_alphanumeric() || c == '_'))
}

/// Batch generate fixes for all issues that have source code available.
pub fn generate_fixes_for_issues(
    issues: &mut [Issue],
    sources: &std::collections::HashMap<String, String>,
) {
    for issue in issues.iter_mut() {
        if issue.fix.is_some() { continue; }
        let source = match sources.get(&issue.file) {
            Some(s) => s,
            None => continue,
        };
        let lang = match Language::from_path(Path::new(&issue.file)) {
            Some(l) => l,
            None => continue,
        };
        issue.fix = generate_fix(issue, source, lang);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use wrkr_core::issue::{AnalysisLevel, Category};

    fn make_test_issue(code: &'static str, category: Category, msg: &str, file: &str, line: u32) -> Issue {
        Issue {
            file: file.to_string(),
            line, col: 0, end_line: line, end_col: 0,
            severity: Severity::Error,
            code,
            message: msg.to_string(),
            category,
            level: AnalysisLevel::AstPattern,
            fix: None,
        }
    }

    #[test]
    fn fix_secret_leak_python() {
        let issue = make_test_issue("DIM701", Category::SecretLeak, "hardcoded API key", "app.py", 5);
        let source = "x = 1\ny = 2\nz = 3\nw = 4\napi_key = \"sk-1234567890abcdef\"\n";
        let fix = generate_fix(&issue, source, Language::Python);
        assert!(fix.is_some());
        let fix = fix.unwrap();
        assert!(fix.description.contains("environment variable"));
        assert!(fix.patch.new_text.contains("os.environ"));
    }

    #[test]
    fn fix_xss_innerhtml() {
        let issue = make_test_issue("WRKR79", Category::Security, "potential XSS via innerHTML", "app.tsx", 3);
        let source = "const x = 1;\nconst y = 2;\nel.innerHTML = userInput;\n";
        let fix = generate_fix(&issue, source, Language::TypeScript);
        assert!(fix.is_some());
        assert!(fix.unwrap().patch.new_text.contains("textContent"));
    }

    #[test]
    fn fix_unwrap_rust() {
        let issue = make_test_issue("DIM476", Category::Bug, "potential null/unwrap panic", "src/main.rs", 2);
        let source = "fn main() {\n    let x = some_option.unwrap();\n}\n";
        let fix = generate_fix(&issue, source, Language::Rust);
        assert!(fix.is_some());
        assert!(fix.unwrap().patch.new_text.contains("unwrap_or_default"));
    }

    #[test]
    fn fix_dead_code() {
        let issue = make_test_issue("DIM300", Category::DeadCode, "unused function", "lib.rs", 1);
        let source = "fn unused() { }\n";
        let fix = generate_fix(&issue, source, Language::Rust);
        assert!(fix.is_some());
        assert!(fix.unwrap().patch.new_text.is_empty());
    }

    #[test]
    fn no_fix_for_unknown() {
        let issue = make_test_issue("DIM999", Category::Complexity, "too complex", "main.rs", 1);
        let source = "fn complex() { }\n";
        let fix = generate_fix(&issue, source, Language::Rust);
        assert!(fix.is_none());
    }
}
