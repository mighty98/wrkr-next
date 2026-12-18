//! Real mutation testing runner.
//!
//! Actually compiles and runs mutated code to verify if tests
//! catch the mutations. Computes real mutation scores.

use crate::mutation_testgen::{Mutant, MutantKind, MutantStatus};
use crate::sandbox::{self, SandboxConfig};
use wrkr_parser::Language;
use serde::{Deserialize, Serialize};
use std::path::Path;
use std::time::{Duration, Instant};

/// Configuration for the mutation runner.
#[derive(Debug, Clone)]
pub struct MutationRunConfig {
    pub timeout_per_mutant: Duration,
    pub max_mutants: usize,
    pub sandbox_config: SandboxConfig,
}

impl Default for MutationRunConfig {
    fn default() -> Self {
        Self {
            timeout_per_mutant: Duration::from_secs(30),
            max_mutants: 50,
            sandbox_config: SandboxConfig {
                timeout: Duration::from_secs(30),
                max_output_bytes: 64 * 1024,
                allow_network: false,
                writable_dirs: vec![],
                readable_dirs: vec![],
            },
        }
    }
}

/// Result of running all mutants.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct MutationRunResult {
    pub total_mutants: usize,
    pub killed: usize,
    pub survived: usize,
    pub timeout: usize,
    pub errors: usize,
    pub mutation_score: f32,
    pub duration_ms: u64,
    pub mutant_results: Vec<MutantRunResult>,
}

/// Result of a single mutant execution.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct MutantRunResult {
    pub line: u32,
    pub kind: String,
    pub description: String,
    pub original: String,
    pub mutated: String,
    pub status: MutantExecutionStatus,
    pub duration_ms: u64,
    pub test_output: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
pub enum MutantExecutionStatus {
    Killed,
    Survived,
    Timeout,
    CompileError,
    RuntimeError,
}

/// Run mutation testing on a source file.
pub fn run_mutation_tests(
    source: &str,
    file_path: &str,
    test_command: &str,
    project_root: &Path,
    _lang: Language,
    mutants: &[Mutant],
    config: &MutationRunConfig,
) -> MutationRunResult {
    let start = Instant::now();
    let mut results = Vec::new();
    let mut killed = 0usize;
    let mut survived = 0usize;
    let mut timeouts = 0usize;
    let mut errors = 0usize;

    let original_path = project_root.join(file_path);
    let backup_content = source.to_string();
    let cwd = project_root.to_string_lossy().to_string();

    let parts: Vec<&str> = test_command.split_whitespace().collect();
    let (cmd, args_slice): (&str, &[&str]) = match parts.as_slice() {
        [] => ("", &[]),
        [c, rest @ ..] => (*c, rest),
    };

    if cmd.is_empty() {
        return MutationRunResult {
            total_mutants: 0,
            killed: 0,
            survived: 0,
            timeout: 0,
            errors: 0,
            mutation_score: 0.0,
            duration_ms: start.elapsed().as_millis() as u64,
            mutant_results: vec![],
        };
    }

    for mutant in mutants.iter().take(config.max_mutants) {
        let mutant_start = Instant::now();

        // Apply mutation
        let mutated_source = apply_mutation(source, mutant);

        // Write mutated file
        if std::fs::write(&original_path, &mutated_source).is_err() {
            errors += 1;
            results.push(MutantRunResult {
                line: mutant.line,
                kind: format!("{:?}", mutant.kind),
                description: mutant.description.clone(),
                original: mutant.original.clone(),
                mutated: mutant.mutated.clone(),
                status: MutantExecutionStatus::RuntimeError,
                duration_ms: mutant_start.elapsed().as_millis() as u64,
                test_output: "Failed to write mutated file".to_string(),
            });
            continue;
        }

        // Run tests
        let exec = sandbox::exec(cmd, args_slice, &cwd, &config.sandbox_config);

        // Restore original
        let _ = std::fs::write(&original_path, &backup_content);

        let status = if exec.timed_out {
            timeouts += 1;
            MutantExecutionStatus::Timeout
        } else if !exec.success {
            killed += 1;
            MutantExecutionStatus::Killed
        } else {
            survived += 1;
            MutantExecutionStatus::Survived
        };

        let output: String = exec.stdout.chars().take(500).collect();

        results.push(MutantRunResult {
            line: mutant.line,
            kind: format!("{:?}", mutant.kind),
            description: mutant.description.clone(),
            original: mutant.original.clone(),
            mutated: mutant.mutated.clone(),
            status,
            duration_ms: mutant_start.elapsed().as_millis() as u64,
            test_output: output,
        });
    }

    let total = killed + survived + timeouts + errors;
    let mutation_score = if total > 0 {
        killed as f32 / total as f32
    } else {
        0.0
    };

    MutationRunResult {
        total_mutants: total,
        killed,
        survived,
        timeout: timeouts,
        errors,
        mutation_score,
        duration_ms: start.elapsed().as_millis() as u64,
        mutant_results: results,
    }
}

fn apply_mutation(source: &str, mutant: &Mutant) -> String {
    let lines: Vec<&str> = source.lines().collect();
    let mut result = Vec::new();
    let target_line = mutant.line.saturating_sub(1) as usize;

    for (i, line) in lines.iter().enumerate() {
        if i == target_line {
            result.push(mutant.mutated.as_str());
        } else {
            result.push(*line);
        }
    }
    result.join("\n")
}

/// Infer the test command for a project based on language and common patterns.
pub fn infer_test_command(project_root: &Path, lang: Language) -> String {
    match lang {
        Language::Rust => {
            if project_root.join("Cargo.toml").exists() {
                "cargo test".to_string()
            } else {
                "rustc --test".to_string()
            }
        }
        Language::Python => {
            if project_root.join("pytest.ini").exists()
                || project_root.join("pyproject.toml").exists()
            {
                "pytest -x -q".to_string()
            } else {
                "python -m pytest -x -q".to_string()
            }
        }
        Language::TypeScript | Language::Tsx => {
            if project_root.join("vitest.config.ts").exists()
                || project_root.join("vitest.config.js").exists()
            {
                "npx vitest run".to_string()
            } else if project_root.join("jest.config.ts").exists()
                || project_root.join("jest.config.js").exists()
            {
                "npx jest --bail".to_string()
            } else {
                "npm test".to_string()
            }
        }
        Language::Go => "go test ./...".to_string(),
        Language::Java => {
            if project_root.join("pom.xml").exists() {
                "mvn test -q".to_string()
            } else if project_root.join("build.gradle").exists() {
                "gradle test".to_string()
            } else {
                "java -cp . org.junit.runner.JUnitCore".to_string()
            }
        }
        _ => "make test".to_string(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn apply_mutation_replaces_line() {
        let source = "line1\nline2\nline3\n";
        let mutant = Mutant {
            id: "M1".to_string(),
            file_path: "test.rs".to_string(),
            line: 2,
            column: 0,
            kind: MutantKind::ArithmeticReplace,
            original: "line2".to_string(),
            mutated: "MUTATED".to_string(),
            description: "test".to_string(),
            status: MutantStatus::Pending,
        };
        let result = apply_mutation(source, &mutant);
        assert!(result.contains("MUTATED"));
        assert!(result.contains("line1"));
        assert!(!result.contains("line2"));
    }

    #[test]
    fn infer_rust_test_command() {
        let tmp = std::env::temp_dir().join("wrkr_test_mutation");
        let _ = std::fs::create_dir_all(&tmp);
        std::fs::write(tmp.join("Cargo.toml"), "[package]\nname = \"test\"").ok();
        let cmd = infer_test_command(&tmp, Language::Rust);
        assert_eq!(cmd, "cargo test");
        let _ = std::fs::remove_dir_all(&tmp);
    }
}
