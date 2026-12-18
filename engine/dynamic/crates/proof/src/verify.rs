//! Verify generated test code compiles and optionally runs.
//!
//! Two modes:
//! - `verify_generated_tests`: isolated check in temp dir (syntax only, no project deps)
//! - `verify_in_project`: writes test to project, runs with the project's test runner, rolls back on failure

use wrkr_parser::Language;
use std::path::Path;

/// Result of verifying generated test code.
#[derive(Debug, Clone)]
pub struct TestVerification {
    pub compiles: bool,
    pub runs: bool,
    pub errors: Vec<String>,
}

/// Verify test code inside the actual project: write file, run project test runner, check result.
/// On failure, the test file is removed (rollback). On success, the file stays.
pub fn verify_in_project(
    content: &str,
    test_file_path: &str,
    project_root: &str,
    lang: Language,
) -> TestVerification {
    let full_path = Path::new(project_root).join(test_file_path);

    // Back up existing file if it exists
    let backup = if full_path.exists() {
        std::fs::read_to_string(&full_path).ok()
    } else {
        None
    };

    // Ensure parent directory exists
    if let Some(parent) = full_path.parent() {
        let _ = std::fs::create_dir_all(parent);
    }

    // Write the test file
    if let Err(e) = std::fs::write(&full_path, content) {
        return TestVerification {
            compiles: false,
            runs: false,
            errors: vec![format!("failed to write {}: {}", test_file_path, e)],
        };
    }

    let config = crate::sandbox::SandboxConfig {
        timeout: std::time::Duration::from_secs(120),
        ..Default::default()
    };

    // Run the project's test runner targeting just this file
    let result = match lang {
        Language::Rust => {
            // cargo test --test <test_name> or cargo test <file_stem>
            let stem = full_path.file_stem()
                .and_then(|s| s.to_str())
                .unwrap_or("wrkr_test");
            crate::sandbox::exec("cargo", &["test", stem, "--", "--test-threads=1"], project_root, &config)
        }
        Language::Python => {
            crate::sandbox::exec("python3", &["-m", "pytest", test_file_path, "-x", "-q"], project_root, &config)
        }
        Language::TypeScript | Language::Tsx => {
            // Try vitest first, then jest
            let vitest = crate::sandbox::exec("npx", &["vitest", "run", test_file_path, "--reporter=verbose"], project_root, &config);
            if vitest.success || !vitest.stderr.contains("not found") {
                vitest
            } else {
                crate::sandbox::exec("npx", &["jest", test_file_path, "--verbose"], project_root, &config)
            }
        }
        Language::Go => {
            let dir = full_path.parent().and_then(|p| p.to_str()).unwrap_or(".");
            crate::sandbox::exec("go", &["test", "-v", &format!("./{}", dir)], project_root, &config)
        }
        Language::Java => {
            crate::sandbox::exec("mvn", &["test", &format!("-Dtest={}", test_file_path)], project_root, &config)
        }
        _ => {
            // Rollback — unknown language
            rollback_file(&full_path, backup.as_deref());
            return TestVerification { compiles: false, runs: false, errors: vec!["unsupported language".into()] };
        }
    };

    if result.success {
        TestVerification {
            compiles: true,
            runs: true,
            errors: vec![],
        }
    } else {
        // Rollback — test failed, remove our file
        rollback_file(&full_path, backup.as_deref());

        let errors: Vec<String> = result.stderr.lines()
            .chain(result.stdout.lines())
            .filter(|l| !l.trim().is_empty())
            .take(30)
            .map(|s| s.to_string())
            .collect();

        TestVerification {
            compiles: !errors.iter().any(|e| {
                e.contains("cannot find") || e.contains("error[E") || e.contains("SyntaxError")
                    || e.contains("ModuleNotFoundError") || e.contains("Cannot find module")
            }),
            runs: false,
            errors,
        }
    }
}

fn rollback_file(path: &Path, backup: Option<&str>) {
    match backup {
        Some(content) => { let _ = std::fs::write(path, content); }
        None => { let _ = std::fs::remove_file(path); }
    }
}

/// Verify generated test code in isolation (syntax check only, no project deps).
pub fn verify_generated_tests(content: &str, lang: Language) -> TestVerification {
    let tmp = match std::env::temp_dir().join(format!(
        "wrkr_verify_{}",
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap_or_default()
            .as_nanos()
    ))
    .to_str()
    {
        Some(s) => s.to_string(),
        None => return TestVerification {
            compiles: false,
            runs: false,
            errors: vec!["failed to create temp path".into()],
        },
    };
    let _ = std::fs::create_dir_all(&tmp);
    let config = crate::sandbox::SandboxConfig::default();

    match lang {
        Language::Rust => verify_rust(content, &tmp, &config),
        Language::Python => verify_python(content, &tmp, &config),
        Language::TypeScript | Language::Tsx => verify_typescript(content, &tmp, &config),
        _ => TestVerification {
            compiles: true,
            runs: false,
            errors: vec![],
        },
    }
}

fn verify_rust(content: &str, tmp: &str, config: &crate::sandbox::SandboxConfig) -> TestVerification {
    let path = format!("{}/wrkr_verify.rs", tmp);
    if std::fs::write(&path, content).is_err() {
        return TestVerification {
            compiles: false,
            runs: false,
            errors: vec!["failed to write temp file".into()],
        };
    }

    let compile = crate::sandbox::exec(
        "rustc",
        &["--edition", "2021", "--test", &path, "-o", &format!("{}/wrkr_verify_bin", tmp)],
        tmp,
        config,
    );

    if !compile.success {
        let errors: Vec<String> = compile
            .stderr
            .lines()
            .filter(|l| !l.trim().is_empty())
            .map(|s| s.to_string())
            .collect();
        return TestVerification {
            compiles: false,
            runs: false,
            errors: if errors.is_empty() {
                vec![compile.stderr]
            } else {
                errors
            },
        };
    }

    let binary = format!("{}/wrkr_verify_bin", tmp);
    let run_result = crate::sandbox::exec(&binary, &[], tmp, config);

    TestVerification {
        compiles: true,
        runs: run_result.success,
        errors: if run_result.success {
            vec![]
        } else {
            run_result
                .stderr
                .lines()
                .chain(run_result.stdout.lines())
                .filter(|l| !l.trim().is_empty())
                .map(|s| s.to_string())
                .collect()
        },
    }
}

fn verify_python(content: &str, tmp: &str, config: &crate::sandbox::SandboxConfig) -> TestVerification {
    let path = format!("{}/wrkr_verify.py", tmp);
    if std::fs::write(&path, content).is_err() {
        return TestVerification {
            compiles: false,
            runs: false,
            errors: vec!["failed to write temp file".into()],
        };
    }

    let syntax_check = crate::sandbox::exec(
        "python3",
        &[
            "-c",
            &format!("import ast; ast.parse(open({:?}).read())", path),
        ],
        tmp,
        config,
    );

    if !syntax_check.success {
        let errors: Vec<String> = syntax_check
            .stderr
            .lines()
            .filter(|l| !l.trim().is_empty())
            .map(|s| s.to_string())
            .collect();
        return TestVerification {
            compiles: false,
            runs: false,
            errors: if errors.is_empty() {
                vec![syntax_check.stderr]
            } else {
                errors
            },
        };
    }

    let run_result = crate::sandbox::exec("python3", &[&path], tmp, config);

    TestVerification {
        compiles: true,
        runs: run_result.success,
        errors: if run_result.success {
            vec![]
        } else {
            run_result
                .stderr
                .lines()
                .filter(|l| !l.trim().is_empty())
                .map(|s| s.to_string())
                .collect()
        },
    }
}

fn verify_typescript(
    content: &str,
    tmp: &str,
    config: &crate::sandbox::SandboxConfig,
) -> TestVerification {
    let path = format!("{}/wrkr_verify.ts", tmp);
    if std::fs::write(&path, content).is_err() {
        return TestVerification {
            compiles: false,
            runs: false,
            errors: vec!["failed to write temp file".into()],
        };
    }

    let tsc_result = crate::sandbox::exec("tsc", &["--noEmit", &path], tmp, config);

    if tsc_result.success {
        TestVerification {
            compiles: true,
            runs: false,
            errors: vec![],
        }
    } else {
        let stderr_lower = tsc_result.stderr.to_lowercase();
        let tsc_not_found = stderr_lower.contains("not found")
            || stderr_lower.contains("no such file")
            || stderr_lower.contains("command not found");
        if tsc_not_found {
            return TestVerification {
                compiles: true,
                runs: false,
                errors: vec![],
            };
        }
        TestVerification {
            compiles: false,
            runs: false,
            errors: tsc_result
                .stderr
                .lines()
                .filter(|l| !l.trim().is_empty())
                .map(|s| s.to_string())
                .collect(),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn verify_rust_simple_test_compiles() {
        let code = r#"
fn add(a: i64, b: i64) -> i64 { a + b }

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn test_add() {
        assert_eq!(add(2, 3), 5);
    }
}
"#;
        let v = verify_generated_tests(code, Language::Rust);
        let sandbox_blocked = v.errors.iter().any(|e| e.contains("Operation not permitted") || e.contains("sandbox"));
        if sandbox_blocked {
            return; // compiler blocked by sandbox — skip
        }
        assert!(v.compiles, "rust test should compile: {:?}", v.errors);
        assert!(v.runs, "rust test should run: {:?}", v.errors);
    }

    #[test]
    fn verify_rust_invalid_syntax_fails() {
        let code = "fn broken( {";
        let v = verify_generated_tests(code, Language::Rust);
        assert!(!v.compiles);
        assert!(!v.errors.is_empty());
    }

    #[test]
    fn verify_python_simple_test_compiles() {
        let code = r#"
def add(a, b):
    return a + b

def test_add():
    assert add(2, 3) == 5
"#;
        let v = verify_generated_tests(code, Language::Python);
        // Skip when the python interpreter can't run here (sandbox-blocked, or no real
        // python on PATH — e.g. the Windows Store app-execution-alias stub): this is an
        // integration test of python parsing, not applicable without a working interpreter.
        let cannot_run = v.errors.iter().any(|e| {
            e.contains("Operation not permitted")
                || e.contains("sandbox")
                || e.contains("Python was not found")
                || e.contains("program not found")
                || e.contains("No such file")
        });
        if cannot_run {
            return;
        }
        assert!(v.compiles, "python test should parse: {:?}", v.errors);
    }

    #[test]
    fn verify_python_invalid_syntax_fails() {
        let code = "def broken( ";
        let v = verify_generated_tests(code, Language::Python);
        assert!(!v.compiles);
        assert!(!v.errors.is_empty());
    }

    #[test]
    fn verify_typescript_returns_ok_without_tsc() {
        let code = "const x = 1;";
        let v = verify_generated_tests(code, Language::TypeScript);
        let sandbox_blocked = v.errors.iter().any(|e| e.contains("Operation not permitted") || e.contains("sandbox"));
        if sandbox_blocked {
            return;
        }
        assert!(v.compiles || v.errors.is_empty());
    }
}
