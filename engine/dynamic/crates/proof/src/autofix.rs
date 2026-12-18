//! Auto-fix generation for contract violations.
//!
//! When a contract is violated (by SMT counterexample or fuzzer crash),
//! this module diagnoses the violation, generates a language-aware patch,
//! and re-verifies the fix using SMT. If the fix passes, it's stored
//! alongside the contract for developer review.

use crate::contract::{
    AnnotatedContract, ContractStatus, Precondition,
};
use crate::smt::{self, SmtResult};
use wrkr_parser::Language;
use std::collections::HashMap;

/// A generated fix for a contract violation.
#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
pub struct ContractFix {
    pub symbol_hash: u64,
    pub symbol_name: String,
    pub file_path: String,
    pub strategy: FixStrategy,
    pub patch: Patch,
    pub verified: bool,
    pub verification_time_ms: u64,
}

/// The type of fix being applied.
#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
pub enum FixStrategy {
    InsertNullGuard { param: String },
    InsertRangeCheck { param: String, min: i64, max: i64 },
    InsertEmptyCheck { param: String },
    ReplaceUnwrap { line: usize },
    InsertSanitizer { param: String, sink: String, cwe: Option<u32> },
    InsertErrorHandler { pattern: String },
}

/// A code patch — old text to replace with new text.
#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
pub struct Patch {
    pub file_path: String,
    pub line: usize,
    pub old_text: String,
    pub new_text: String,
    pub description: String,
}

/// Diagnose a violation and generate fix strategies.
pub fn diagnose_violation(
    contract: &AnnotatedContract,
    counterexample: &HashMap<String, smt::SmtValue>,
) -> Vec<FixStrategy> {
    let mut strategies = Vec::new();

    // Check which preconditions are missing guards
    for ap in &contract.preconditions {
        match &ap.condition {
            Precondition::ParamNonNull { param } => {
                if counterexample.get(param).map(|v| matches!(v, smt::SmtValue::Null)).unwrap_or(false) {
                    strategies.push(FixStrategy::InsertNullGuard {
                        param: param.clone(),
                    });
                }
            }
            Precondition::ParamRange { param, min, max } => {
                if let Some(smt::SmtValue::Int(v)) = counterexample.get(param) {
                    if *v < *min || *v > *max {
                        strategies.push(FixStrategy::InsertRangeCheck {
                            param: param.clone(),
                            min: *min,
                            max: *max,
                        });
                    }
                }
            }
            Precondition::ParamNonEmpty { param } => {
                strategies.push(FixStrategy::InsertEmptyCheck {
                    param: param.clone(),
                });
            }
            Precondition::ParamSanitized { param, before_sink, cwe } => {
                strategies.push(FixStrategy::InsertSanitizer {
                    param: param.clone(),
                    sink: before_sink.clone(),
                    cwe: *cwe,
                });
            }
            _ => {}
        }
    }

    // If violation is NeverPanics, look for unwrap patterns
    if let ContractStatus::Violated { ref counterexample, .. } = contract.status {
        if counterexample.contains("panic") || counterexample.contains("unwrap") {
            strategies.push(FixStrategy::ReplaceUnwrap { line: 0 });
        }
    }

    // Always suggest error handler as fallback
    if strategies.is_empty() {
        strategies.push(FixStrategy::InsertErrorHandler {
            pattern: "return Err".into(),
        });
    }

    strategies
}

/// Generate a concrete code patch for a fix strategy.
pub fn generate_patch(
    source: &str,
    strategy: &FixStrategy,
    lang: Language,
    file_path: &str,
) -> Option<Patch> {
    let lines: Vec<&str> = source.lines().collect();
    if lines.is_empty() {
        return None;
    }

    match strategy {
        FixStrategy::InsertNullGuard { param } => {
            let guard = match lang {
                Language::Rust => format!(
                    "    if {p}.is_none() {{ return Err(\"{p} must not be null\".into()); }}\n",
                    p = param
                ),
                Language::Python => format!(
                    "    if {p} is None:\n        raise ValueError(\"{p} must not be None\")\n",
                    p = param
                ),
                Language::TypeScript | Language::Tsx => format!(
                    "    if ({p} == null) throw new Error(\"{p} must not be null\");\n",
                    p = param
                ),
                Language::Go => format!(
                    "    if {p} == nil {{ return fmt.Errorf(\"{p} must not be nil\") }}\n",
                    p = param
                ),
                Language::Java => format!(
                    "    if ({p} == null) throw new IllegalArgumentException(\"{p} must not be null\");\n",
                    p = param
                ),
                _ => return None,
            };

            // Insert after function signature (first line with '{' or ':')
            let insert_line = find_body_start(&lines, lang)?;
            Some(Patch {
                file_path: file_path.to_string(),
                line: insert_line + 1,
                old_text: lines.get(insert_line).unwrap_or(&"").to_string(),
                new_text: format!("{}{}", lines.get(insert_line).unwrap_or(&""), guard),
                description: format!("Add null guard for parameter `{}`", param),
            })
        }

        FixStrategy::InsertRangeCheck { param, min, max } => {
            let guard = match lang {
                Language::Rust => format!(
                    "    if {p} < {min} || {p} > {max} {{ return Err(format!(\"{p} out of range: {{}}\", {p})); }}\n",
                    p = param, min = min, max = max
                ),
                Language::Python => format!(
                    "    if not ({min} <= {p} <= {max}):\n        raise ValueError(f\"{p} out of range: {{{p}}}\")\n",
                    p = param, min = min, max = max
                ),
                Language::TypeScript | Language::Tsx => format!(
                    "    if ({p} < {min} || {p} > {max}) throw new RangeError(`{p} out of range: ${{{p}}}`);\n",
                    p = param, min = min, max = max
                ),
                Language::Go => format!(
                    "    if {p} < {min} || {p} > {max} {{ return fmt.Errorf(\"{p} out of range: %d\", {p}) }}\n",
                    p = param, min = min, max = max
                ),
                _ => return None,
            };

            let insert_line = find_body_start(&lines, lang)?;
            Some(Patch {
                file_path: file_path.to_string(),
                line: insert_line + 1,
                old_text: lines.get(insert_line).unwrap_or(&"").to_string(),
                new_text: format!("{}{}", lines.get(insert_line).unwrap_or(&""), guard),
                description: format!("Add range check for `{}` ({}..{})", param, min, max),
            })
        }

        FixStrategy::InsertEmptyCheck { param } => {
            let guard = match lang {
                Language::Rust => format!(
                    "    if {p}.is_empty() {{ return Err(\"{p} must not be empty\".into()); }}\n",
                    p = param
                ),
                Language::Python => format!(
                    "    if not {p}:\n        raise ValueError(\"{p} must not be empty\")\n",
                    p = param
                ),
                Language::TypeScript | Language::Tsx => format!(
                    "    if (!{p} || {p}.length === 0) throw new Error(\"{p} must not be empty\");\n",
                    p = param
                ),
                Language::Go => format!(
                    "    if len({p}) == 0 {{ return fmt.Errorf(\"{p} must not be empty\") }}\n",
                    p = param
                ),
                _ => return None,
            };

            let insert_line = find_body_start(&lines, lang)?;
            Some(Patch {
                file_path: file_path.to_string(),
                line: insert_line + 1,
                old_text: lines.get(insert_line).unwrap_or(&"").to_string(),
                new_text: format!("{}{}", lines.get(insert_line).unwrap_or(&""), guard),
                description: format!("Add empty check for parameter `{}`", param),
            })
        }

        FixStrategy::ReplaceUnwrap { .. } => {
            // Find `.unwrap()` calls and replace with safer alternatives
            for (i, line) in lines.iter().enumerate() {
                if line.contains(".unwrap()") {
                    let new_line = match lang {
                        Language::Rust => line.replace(".unwrap()", ".unwrap_or_default()"),
                        _ => continue,
                    };
                    return Some(Patch {
                        file_path: file_path.to_string(),
                        line: i + 1,
                        old_text: line.to_string(),
                        new_text: new_line,
                        description: "Replace `.unwrap()` with `.unwrap_or_default()` to prevent panic".into(),
                    });
                }
                if line.contains(".expect(") {
                    let new_line = match lang {
                        Language::Rust => {
                            let re = regex::Regex::new(r"\.expect\([^)]*\)").ok()?;
                            re.replace(line, ".unwrap_or_default()").to_string()
                        }
                        _ => continue,
                    };
                    return Some(Patch {
                        file_path: file_path.to_string(),
                        line: i + 1,
                        old_text: line.to_string(),
                        new_text: new_line,
                        description: "Replace `.expect()` with `.unwrap_or_default()` to prevent panic".into(),
                    });
                }
            }
            None
        }

        FixStrategy::InsertSanitizer { param, sink, cwe } => {
            let sanitizer = match (lang, cwe) {
                (Language::Rust, Some(89)) => format!(
                    "    let {p} = sqlx::query!(...).bind(&{p}); // parameterize SQL\n", p = param
                ),
                (Language::Python, Some(89)) => format!(
                    "    # Use parameterized query instead of string formatting\n"
                ),
                (Language::Rust, Some(78)) => format!(
                    "    let {p} = shell_escape::escape({p}.into()); // escape shell\n", p = param
                ),
                (Language::Python, Some(78)) => format!(
                    "    {p} = shlex.quote({p})  # escape shell input\n", p = param
                ),
                _ => format!(
                    "    // TODO: sanitize `{}` before passing to `{}`\n", param, sink
                ),
            };

            let insert_line = find_body_start(&lines, lang)?;
            Some(Patch {
                file_path: file_path.to_string(),
                line: insert_line + 1,
                old_text: lines.get(insert_line).unwrap_or(&"").to_string(),
                new_text: format!("{}{}", lines.get(insert_line).unwrap_or(&""), sanitizer),
                description: format!(
                    "Sanitize `{}` before sink `{}`{}",
                    param,
                    sink,
                    cwe.map(|c| format!(" (CWE-{})", c)).unwrap_or_default()
                ),
            })
        }

        FixStrategy::InsertErrorHandler { pattern } => {
            let guard = match lang {
                Language::Rust => "    // TODO: Add error handling for this code path\n".to_string(),
                Language::Python => "    # TODO: Add error handling for this code path\n".to_string(),
                _ => format!("    // TODO: Add error handling ({})\n", pattern),
            };

            let insert_line = find_body_start(&lines, lang)?;
            Some(Patch {
                file_path: file_path.to_string(),
                line: insert_line + 1,
                old_text: lines.get(insert_line).unwrap_or(&"").to_string(),
                new_text: format!("{}{}", lines.get(insert_line).unwrap_or(&""), guard),
                description: "Add error handling".into(),
            })
        }
    }
}

/// Find the line index where the function body starts (after signature).
fn find_body_start(lines: &[&str], lang: Language) -> Option<usize> {
    match lang {
        Language::Python => {
            for (i, line) in lines.iter().enumerate() {
                if line.trim_end().ends_with(':') && (line.contains("def ") || line.contains("async def ")) {
                    return Some(i);
                }
            }
            Some(0)
        }
        _ => {
            for (i, line) in lines.iter().enumerate() {
                if line.contains('{') {
                    return Some(i);
                }
            }
            Some(0)
        }
    }
}

/// Generate fixes for all violated contracts and optionally re-verify them.
pub fn generate_fixes(
    contracts: &[AnnotatedContract],
    graph: &wrkr_core::graph::Graph,
    verify: bool,
) -> Vec<ContractFix> {
    let mut fixes = Vec::new();

    for contract in contracts {
        let counterexample = match &contract.status {
            ContractStatus::Violated { counterexample, .. } => counterexample.clone(),
            _ => continue,
        };

        let sym = match graph.get(contract.symbol_hash) {
            Some(s) => s,
            None => continue,
        };

        let source = sym.source();
        if source.is_empty() {
            continue;
        }

        let file_path = graph.file_path(sym.file_id).unwrap_or_default();
        let lang = match Language::from_path(std::path::Path::new(&file_path)) {
            Some(l) => l,
            None => continue,
        };

        // Build a simple counterexample map from the string
        let cx_map = parse_counterexample_string(&counterexample);
        let strategies = diagnose_violation(contract, &cx_map);

        for strategy in strategies {
            let patch = match generate_patch(&source, &strategy, lang, &file_path) {
                Some(p) => p,
                None => continue,
            };

            let (verified, verification_time_ms) = if verify {
                // Apply patch in memory and re-verify with SMT
                let patched_source = apply_patch_to_source(&source, &patch);
                let mut patched_contract = contract.clone();
                patched_contract.status = ContractStatus::Inferred;

                match smt::verify_contract_smt(&patched_contract, &patched_source, lang) {
                    SmtResult::Proven { proof_time_ms } => (true, proof_time_ms),
                    SmtResult::Violated { proof_time_ms, .. } => (false, proof_time_ms),
                    SmtResult::Unknown { .. } => (false, 0),
                }
            } else {
                (false, 0)
            };

            fixes.push(ContractFix {
                symbol_hash: contract.symbol_hash,
                symbol_name: contract.symbol_name.clone(),
                file_path: file_path.clone(),
                strategy,
                patch,
                verified,
                verification_time_ms,
            });

            // Only keep the first verified fix per symbol
            if verified {
                break;
            }
        }
    }

    fixes
}

fn parse_counterexample_string(s: &str) -> HashMap<String, smt::SmtValue> {
    let mut map = HashMap::new();
    // Parse simple "X crash(es) found in Y mutations" format
    if s.contains("crash") {
        map.insert("__panics".into(), smt::SmtValue::Bool(true));
    }
    map
}

fn apply_patch_to_source(source: &str, patch: &Patch) -> String {
    let lines: Vec<&str> = source.lines().collect();
    let mut result = Vec::new();
    for (i, line) in lines.iter().enumerate() {
        if i + 1 == patch.line && !patch.old_text.is_empty() {
            result.push(patch.new_text.as_str());
        } else {
            result.push(line);
        }
    }
    result.join("\n")
}
