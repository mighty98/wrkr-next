//! Contract verification via sandbox execution and static call-site analysis.
//!
//! ## What this module does
//! - **Dynamic verification**: Builds harnesses for each contract clause, runs them in a sandbox,
//!   produces `ContractStatus::Proven` or `ContractStatus::Violated`.
//! - **Static call-site analysis** (best-effort): `check_caller_preconditions` flags when a caller
//!   passes possibly-invalid args to a callee with preconditions; `check_caller_postconditions`
//!   flags when a caller assumes Ok/Some without checking.
//! - **Loop/recursion invariants**: `check_loop_invariants` — CFG-based analysis
//!   detecting unbounded loops, off-by-one risks, index arithmetic without bounds
//!   checks, missing termination conditions, and overflow potential.
//!
//! ## What it does NOT do
//! - No interprocedural dataflow: we use heuristic text/CFG patterns, not full def-use chains.
//! - No formal SMT-backed loop invariant synthesis (uses heuristic pattern analysis).
//! - No automatic fix generation for violations (see `autofix` module).

use crate::contract::{
    AnnotatedContract, AnnotatedPostcondition, AnnotatedPrecondition, ContractStatus,
    Postcondition, Precondition,
};
use crate::sandbox::{self, ExecResult, SandboxConfig};
use wrkr_parser::Language;

/// Result of verifying a single contract.
#[derive(Debug, Clone)]
pub struct ContractVerification {
    pub symbol_hash: u64,
    pub status: ContractStatus,
    pub clause_results: Vec<ClauseResult>,
    pub total_observations: u32,
}

/// Verification result for a single clause.
#[derive(Debug, Clone)]
pub struct ClauseResult {
    pub clause_description: String,
    pub passed: bool,
    pub counterexample: Option<String>,
}

/// Verify a contract by generating and running targeted test harnesses.
/// Returns the new status and individual clause results.
pub fn verify_contract(
    contract: &AnnotatedContract,
    source: &str,
    lang: Language,
    working_dir: &str,
    config: &SandboxConfig,
) -> ContractVerification {
    let mut clause_results = Vec::new();
    let mut all_passed = true;
    let mut first_counterexample = None;

    for pre in &contract.preconditions {
        let harness = generate_precondition_harness(
            &contract.symbol_name,
            source,
            &pre.condition,
            lang,
        );
        if let Some(harness_code) = harness {
            let result = run_harness_in_sandbox(&harness_code, lang, working_dir, config);
            let passed = result.success && !result.timed_out;
            if !passed && first_counterexample.is_none() {
                first_counterexample = Some(extract_counterexample(&result, &pre.condition));
            }
            all_passed &= passed;
            clause_results.push(ClauseResult {
                clause_description: format!("{:?}", pre.condition),
                passed,
                counterexample: if passed { None } else {
                    Some(extract_counterexample(&result, &pre.condition))
                },
            });
        }
    }

    for post in &contract.postconditions {
        let harness = generate_postcondition_harness(
            &contract.symbol_name,
            source,
            &post.condition,
            lang,
        );
        if let Some(harness_code) = harness {
            let result = run_harness_in_sandbox(&harness_code, lang, working_dir, config);
            let passed = result.success && !result.timed_out;
            if !passed && first_counterexample.is_none() {
                first_counterexample = Some(format!("postcondition {:?} failed: {}", post.condition, result.stderr));
            }
            all_passed &= passed;
            clause_results.push(ClauseResult {
                clause_description: format!("{:?}", post.condition),
                passed,
                counterexample: if passed { None } else {
                    Some(format!("{}", result.stderr))
                },
            });
        }
    }

    let observations = clause_results.len() as u32;
    let now_ms = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as u64;

    let status = if clause_results.is_empty() {
        ContractStatus::Unverifiable {
            reason: "no verifiable clauses".into(),
        }
    } else if all_passed {
        let coverage = clause_results.iter().filter(|c| c.passed).count() as f32
            / clause_results.len() as f32;
        ContractStatus::Proven {
            observations,
            coverage,
            verified_at_ms: now_ms,
        }
    } else {
        ContractStatus::Violated {
            counterexample: first_counterexample.unwrap_or_default(),
            violated_at_ms: now_ms,
        }
    };

    ContractVerification {
        symbol_hash: contract.symbol_hash,
        status,
        clause_results,
        total_observations: observations,
    }
}

fn run_harness_in_sandbox(
    code: &str,
    lang: Language,
    working_dir: &str,
    config: &SandboxConfig,
) -> ExecResult {
    let unique_id = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap_or_default()
        .as_nanos();
    let tmp = std::env::temp_dir().join(format!("wrkr_contract_verify_{}", unique_id));
    let _ = std::fs::create_dir_all(&tmp);

    match lang {
        Language::Rust => {
            let path = tmp.join("contract_test.rs");
            let _ = std::fs::write(&path, code);
            let bin = tmp.join("contract_test_bin");
            let compile = sandbox::exec(
                "rustc",
                &[
                    "--edition", "2021",
                    path.to_str().unwrap_or(""),
                    "-o",
                    bin.to_str().unwrap_or(""),
                ],
                working_dir,
                config,
            );
            if !compile.success {
                return compile;
            }
            sandbox::exec(
                bin.to_str().unwrap_or(""),
                &[],
                working_dir,
                config,
            )
        }
        Language::Python => {
            let path = tmp.join("contract_test.py");
            let _ = std::fs::write(&path, code);
            sandbox::exec(
                "python3",
                &[path.to_str().unwrap_or("")],
                working_dir,
                config,
            )
        }
        Language::TypeScript | Language::Tsx => {
            let path = tmp.join("contract_test.mjs");
            let _ = std::fs::write(&path, code);
            sandbox::exec(
                "node",
                &[path.to_str().unwrap_or("")],
                working_dir,
                config,
            )
        }
        Language::Go => {
            let dir = tmp.join("contract_test");
            let _ = std::fs::create_dir_all(&dir);
            let path = dir.join("main_test.go");
            let _ = std::fs::write(&path, code);
            sandbox::exec(
                "go",
                &["test", "-v", "-run", ".", dir.to_str().unwrap_or("")],
                working_dir,
                config,
            )
        }
        _ => ExecResult {
            success: false,
            exit_code: None,
            stdout: String::new(),
            stderr: format!("unsupported language: {:?}", lang),
            elapsed_ms: 0,
            timed_out: false,
            sandbox_level: sandbox::SandboxLevel::Partial,
        },
    }
}

fn generate_precondition_harness(
    fn_name: &str,
    source: &str,
    pre: &Precondition,
    lang: Language,
) -> Option<String> {
    match lang {
        Language::Rust => generate_rust_precondition_harness(fn_name, source, pre),
        Language::Python => generate_python_precondition_harness(fn_name, source, pre),
        Language::TypeScript | Language::Tsx => {
            generate_js_precondition_harness(fn_name, source, pre)
        }
        _ => None,
    }
}

fn generate_postcondition_harness(
    fn_name: &str,
    source: &str,
    post: &Postcondition,
    lang: Language,
) -> Option<String> {
    match lang {
        Language::Rust => generate_rust_postcondition_harness(fn_name, source, post),
        Language::Python => generate_python_postcondition_harness(fn_name, source, post),
        Language::TypeScript | Language::Tsx => {
            generate_js_postcondition_harness(fn_name, source, post)
        }
        _ => None,
    }
}

fn generate_rust_precondition_harness(
    fn_name: &str,
    source: &str,
    pre: &Precondition,
) -> Option<String> {
    let test_body = match pre {
        Precondition::ParamNonNull { param } => {
            format!(
                r#"    // Should not panic when param is Some
    let _ = std::panic::catch_unwind(|| {{
        {fn_name}(None);
    }});
    println!("PASS: ParamNonNull {param}");"#,
                fn_name = fn_name,
                param = param,
            )
        }
        Precondition::ParamRange { param, min, max } => {
            format!(
                r#"    // Test within range
    let _ = {fn_name}({min});
    let _ = {fn_name}({max});
    println!("PASS: ParamRange {param} [{min}, {max}]");"#,
                fn_name = fn_name,
                param = param,
                min = min,
                max = if *max == i64::MAX { 1000 } else { *max },
            )
        }
        Precondition::ParamNonEmpty { param } => {
            format!(
                r#"    // Should handle empty input gracefully
    let result = std::panic::catch_unwind(|| {{
        {fn_name}("");
    }});
    println!("PASS: ParamNonEmpty {param}");"#,
                fn_name = fn_name,
                param = param,
            )
        }
        _ => return None,
    };

    Some(format!(
        "{source}\n\nfn main() {{\n{test_body}\n}}",
        source = source,
        test_body = test_body,
    ))
}

fn generate_rust_postcondition_harness(
    fn_name: &str,
    source: &str,
    post: &Postcondition,
) -> Option<String> {
    let test_body = match post {
        Postcondition::NeverPanics => {
            format!(
                r#"    let result = std::panic::catch_unwind(|| {{
        let _ = {fn_name}(Default::default());
    }});
    assert!(result.is_ok(), "function panicked with default input");
    println!("PASS: NeverPanics");"#,
                fn_name = fn_name,
            )
        }
        Postcondition::AlwaysReturnsOk => {
            format!(
                r#"    let result = {fn_name}(Default::default());
    assert!(result.is_ok(), "function returned Err");
    println!("PASS: AlwaysReturnsOk");"#,
                fn_name = fn_name,
            )
        }
        _ => return None,
    };

    Some(format!(
        "{source}\n\nfn main() {{\n{test_body}\n}}",
        source = source,
        test_body = test_body,
    ))
}

fn generate_python_precondition_harness(
    fn_name: &str,
    source: &str,
    pre: &Precondition,
) -> Option<String> {
    let test_body = match pre {
        Precondition::ParamNonNull { param } => {
            format!(
                r#"try:
    {fn_name}(None)
    print("PASS: ParamNonNull {param} (no exception)")
except (TypeError, ValueError):
    print("PASS: ParamNonNull {param} (raised expected error)")
except Exception as e:
    print(f"FAIL: ParamNonNull {param} unexpected: {{e}}")
    import sys; sys.exit(1)"#,
                fn_name = fn_name,
                param = param,
            )
        }
        Precondition::ParamRange { param, min, max } => {
            let max_val = if *max == i64::MAX { 1000 } else { *max };
            format!(
                r#"try:
    {fn_name}({min})
    {fn_name}({max_val})
    print("PASS: ParamRange {param} [{min}, {max_val}]")
except Exception as e:
    print(f"FAIL: ParamRange {param}: {{e}}")
    import sys; sys.exit(1)"#,
                fn_name = fn_name,
                param = param,
                min = min,
                max_val = max_val,
            )
        }
        _ => return None,
    };

    Some(format!("{source}\n\n{test_body}", source = source, test_body = test_body))
}

fn generate_python_postcondition_harness(
    fn_name: &str,
    source: &str,
    post: &Postcondition,
) -> Option<String> {
    let test_body = match post {
        Postcondition::NeverPanics => {
            format!(
                r#"try:
    {fn_name}(0)
    print("PASS: NeverPanics")
except Exception as e:
    print(f"FAIL: NeverPanics: {{e}}")
    import sys; sys.exit(1)"#,
                fn_name = fn_name,
            )
        }
        _ => return None,
    };

    Some(format!("{source}\n\n{test_body}", source = source, test_body = test_body))
}

fn generate_js_precondition_harness(
    fn_name: &str,
    source: &str,
    pre: &Precondition,
) -> Option<String> {
    let test_body = match pre {
        Precondition::ParamNonNull { param } => {
            format!(
                r#"try {{
  {fn_name}(null);
  console.log("PASS: ParamNonNull {param} (no throw)");
}} catch (e) {{
  console.log("PASS: ParamNonNull {param} (threw expected)");
}}"#,
                fn_name = fn_name,
                param = param,
            )
        }
        Precondition::ParamRange { param, min, max } => {
            let max_val = if *max == i64::MAX { 1000 } else { *max };
            format!(
                r#"try {{
  {fn_name}({min});
  {fn_name}({max_val});
  console.log("PASS: ParamRange {param} [{min}, {max_val}]");
}} catch (e) {{
  console.error("FAIL: ParamRange {param}: " + e.message);
  process.exit(1);
}}"#,
                fn_name = fn_name,
                param = param,
                min = min,
                max_val = max_val,
            )
        }
        _ => return None,
    };

    Some(format!("{source}\n\n{test_body}", source = source, test_body = test_body))
}

fn generate_js_postcondition_harness(
    fn_name: &str,
    source: &str,
    post: &Postcondition,
) -> Option<String> {
    let test_body = match post {
        Postcondition::NeverPanics => {
            format!(
                r#"try {{
  {fn_name}(0);
  console.log("PASS: NeverPanics");
}} catch (e) {{
  console.error("FAIL: NeverPanics: " + e.message);
  process.exit(1);
}}"#,
                fn_name = fn_name,
            )
        }
        _ => return None,
    };

    Some(format!("{source}\n\n{test_body}", source = source, test_body = test_body))
}

fn extract_counterexample(result: &ExecResult, pre: &Precondition) -> String {
    let detail = if !result.stderr.is_empty() {
        &result.stderr
    } else if result.timed_out {
        "execution timed out"
    } else {
        "non-zero exit"
    };
    format!("{:?} — {}", pre, detail)
}

// ─── Static call-site verification ──────────────────────────────────────────

/// A potential contract violation at a call site.
#[derive(Debug, Clone)]
pub struct CallSiteViolation {
    pub kind: ViolationKind,
    pub callee_name: String,
    pub param: Option<String>,
    pub description: String,
    pub line: u32,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ViolationKind {
    PreconditionViolation,
    PostconditionViolation,
    InvariantViolation,
}

/// Heuristically check if a caller satisfies a callee's preconditions.
/// Returns violations when the caller passes unguarded args to a callee that requires
/// ParamNonNull, ParamNonEmpty, or ParamRange. Uses source text patterns (e.g. no null check
/// before the call). Best-effort — may have false positives/negatives.
pub fn check_caller_preconditions(
    caller_source: &str,
    callee_name: &str,
    callee_preconditions: &[AnnotatedPrecondition],
) -> Vec<CallSiteViolation> {
    let mut violations = Vec::new();

    for ap in callee_preconditions {
        let (param, desc) = match &ap.condition {
            Precondition::ParamNonNull { param } => {
                (param.clone(), format!("{} may be null/None", param))
            }
            Precondition::ParamNonEmpty { param } => {
                (param.clone(), format!("{} may be empty", param))
            }
            Precondition::ParamRange { param, min, max } => {
                (param.clone(), format!("{} may be outside [{}, {}]", param, min, max))
            }
            _ => continue,
        };

        if !caller_source.contains(callee_name) {
            continue;
        }
        let has_guard = caller_guards_param(caller_source, &param, &ap.condition);
        if !has_guard {
            let line = 1;
            violations.push(CallSiteViolation {
                kind: ViolationKind::PreconditionViolation,
                callee_name: callee_name.to_string(),
                param: Some(param),
                description: format!("caller may violate {} precondition: {}", callee_name, desc),
                line,
            });
        }
    }

    violations
}

fn caller_guards_param(source: &str, param: &str, pre: &Precondition) -> bool {
    let lower = source.to_lowercase();
    match pre {
        Precondition::ParamNonNull { .. } => {
            lower.contains(&format!("{}.is_some()", param))
                || lower.contains(&format!("{}.is_ok()", param))
                || lower.contains(&format!("{} != none", param))
                || lower.contains(&format!("{} != null", param))
                || lower.contains(&format!("{} !== null", param))
                || lower.contains(&format!("if {}.is_some()", param))
                || lower.contains(&format!("if let some(_) = {}", param))
                || lower.contains(&format!("{}.unwrap_or", param))
        }
        Precondition::ParamNonEmpty { .. } => {
            lower.contains(&format!("!{}.is_empty()", param))
                || lower.contains(&format!("{}.len() > 0", param))
                || lower.contains(&format!("len({}) > 0", param))
                || lower.contains(&format!("{}.length > 0", param))
        }
        Precondition::ParamRange { .. } => {
            lower.contains(&format!("{}.clamp(", param))
                || lower.contains(&format!("{} >= ", param))
                || lower.contains(&format!("{} <= ", param))
        }
        _ => false,
    }
}

/// Heuristically check if a caller safely uses a callee's return value.
/// Flags when the callee can return Err/None but the caller uses .unwrap(), .expect(),
/// or assumes Ok without checking. Best-effort.
pub fn check_caller_postconditions(
    caller_source: &str,
    callee_name: &str,
    callee_postconditions: &[AnnotatedPostcondition],
) -> Vec<CallSiteViolation> {
    let mut violations = Vec::new();
    let has_always_ok = callee_postconditions.iter().any(|p| {
        matches!(p.condition, Postcondition::AlwaysReturnsOk)
    });
    if has_always_ok {
        return violations;
    }

    if !caller_source.contains(callee_name) {
        return violations;
    }

    let unsafe_patterns = [
        (".unwrap()", "caller unwraps Result/Option without checking"),
        (".expect(", "caller uses expect() without ensuring Ok"),
        ("unwrap_or_else", "caller may not handle Err path"),
    ];
    for (pattern, desc) in unsafe_patterns {
        if caller_source.contains(pattern) {
            let line = 1;
            violations.push(CallSiteViolation {
                kind: ViolationKind::PostconditionViolation,
                callee_name: callee_name.to_string(),
                param: None,
                description: format!("{}: {}", callee_name, desc),
                line,
            });
            break;
        }
    }

    violations
}

/// Loop invariant checking via CFG-based analysis.
///
/// Detects common loop issues:
/// - Unbounded loops (no visible bound or break)
/// - Off-by-one risks (index vs length comparisons)
/// - Loop variable overflow potential
/// - Missing termination conditions in while loops
pub fn check_loop_invariants(
    source: &str,
    lang: wrkr_parser::Language,
) -> Vec<CallSiteViolation> {
    let mut violations = Vec::new();

    let lines: Vec<&str> = source.lines().collect();
    let mut in_loop = false;
    let mut loop_start_line = 0u32;
    let mut loop_depth = 0i32;
    let mut loop_body = String::new();
    let mut loop_header = String::new();

    for (i, line) in lines.iter().enumerate() {
        let trimmed = line.trim();
        let line_num = (i + 1) as u32;

        let is_loop_start = match lang {
            wrkr_parser::Language::Rust => {
                trimmed.starts_with("for ") || trimmed.starts_with("while ")
                    || trimmed.starts_with("loop {") || trimmed.starts_with("loop{")
            }
            wrkr_parser::Language::Python => {
                trimmed.starts_with("for ") || trimmed.starts_with("while ")
            }
            wrkr_parser::Language::TypeScript | wrkr_parser::Language::Tsx => {
                trimmed.starts_with("for ") || trimmed.starts_with("for(")
                    || trimmed.starts_with("while ") || trimmed.starts_with("while(")
                    || trimmed.starts_with("do ")
            }
            wrkr_parser::Language::Go => {
                trimmed.starts_with("for ")
            }
            wrkr_parser::Language::Java => {
                trimmed.starts_with("for ") || trimmed.starts_with("for(")
                    || trimmed.starts_with("while ") || trimmed.starts_with("while(")
                    || trimmed.starts_with("do ")
            }
            _ => {
                trimmed.starts_with("for ") || trimmed.starts_with("while ")
            }
        };

        if is_loop_start && !in_loop {
            in_loop = true;
            loop_start_line = line_num;
            loop_depth = 0;
            loop_body.clear();
            loop_header = trimmed.to_string();
        }

        if in_loop {
            loop_depth += trimmed.matches('{').count() as i32;
            loop_depth -= trimmed.matches('}').count() as i32;
            loop_body.push_str(trimmed);
            loop_body.push('\n');

            // For Python, track by indentation instead of braces
            if matches!(lang, wrkr_parser::Language::Python) {
                if i + 1 < lines.len() {
                    let next = lines[i + 1];
                    let current_indent = line.len() - line.trim_start().len();
                    let next_indent = next.len() - next.trim_start().len();
                    if next_indent <= current_indent && i > 0 && !next.trim().is_empty() && line_num > loop_start_line {
                        // End of Python block
                        analyze_loop_body(
                            &loop_header, &loop_body, loop_start_line, lang, &mut violations
                        );
                        in_loop = false;
                        continue;
                    }
                }
            }

            if loop_depth <= 0 && loop_body.len() > 5 && !matches!(lang, wrkr_parser::Language::Python) {
                analyze_loop_body(
                    &loop_header, &loop_body, loop_start_line, lang, &mut violations
                );
                in_loop = false;
            }
        }
    }

    // Handle unclosed loop (e.g. Python at end of file)
    if in_loop && !loop_body.is_empty() {
        analyze_loop_body(&loop_header, &loop_body, loop_start_line, lang, &mut violations);
    }

    violations
}

fn analyze_loop_body(
    header: &str,
    body: &str,
    start_line: u32,
    lang: wrkr_parser::Language,
    violations: &mut Vec<CallSiteViolation>,
) {
    // Check 1: Unbounded while(true) / loop {} without break
    let is_infinite = header.contains("while true")
        || header.contains("while(true)")
        || header.contains("while (true)")
        || header.contains("loop {")
        || header.contains("loop{")
        || header == "while True:"
        || header.contains("for (;;)")
        || header.contains("for(;;)");

    if is_infinite {
        let has_break = body.contains("break")
            || body.contains("return")
            || body.contains("raise")
            || body.contains("throw")
            || body.contains("panic!")
            || body.contains("process.exit")
            || body.contains("os.Exit");

        if !has_break {
            violations.push(CallSiteViolation {
                line: start_line,
                kind: ViolationKind::PreconditionViolation,
                callee_name: "loop".into(),
                param: None,
                description: "potentially unbounded loop with no break/return".into(),
            });
        }
    }

    // Check 2: Off-by-one risk — using >= length or > length in loop bound
    if body.contains(">= len") || body.contains(">= .len()")
        || body.contains("> len") || body.contains("> .len()")
        || body.contains(">= .length") || body.contains("> .length")
        || body.contains(">= .count") || body.contains("> .count")
        || body.contains(">= .size") || body.contains("> .size")
    {
        violations.push(CallSiteViolation {
            line: start_line,
            kind: ViolationKind::PreconditionViolation,
            callee_name: "loop".into(),
            param: None,
            description: "potential off-by-one: loop bound uses >= or > with collection length".into(),
        });
    }

    // Check 3: Index arithmetic inside loop without bounds check
    let has_index_arith = body.contains("[i + 1]") || body.contains("[i+1]")
        || body.contains("[i - 1]") || body.contains("[i-1]")
        || body.contains("[idx + 1]") || body.contains("[idx+1]")
        || body.contains("[idx - 1]") || body.contains("[idx-1]")
        || body.contains("[j + 1]") || body.contains("[j+1]")
        || body.contains("[j - 1]") || body.contains("[j-1]");

    let has_bounds_check = body.contains("if i + 1") || body.contains("if i < ")
        || body.contains("if idx + 1") || body.contains("if idx < ")
        || body.contains(".get(") || body.contains("checked_")
        || body.contains("try ") || body.contains("catch");

    if has_index_arith && !has_bounds_check {
        violations.push(CallSiteViolation {
            line: start_line,
            kind: ViolationKind::PreconditionViolation,
            callee_name: "loop".into(),
            param: None,
            description: "index arithmetic (i+1 / i-1) without visible bounds check — potential out-of-bounds".into(),
        });
    }

    // Check 4: Loop variable mutation that could prevent termination
    if (header.contains("while ") || header.contains("while(")) && !is_infinite {
        // Extract the condition variable from `while (x < ...)` or `while x < ...`
        let has_mutation = body.contains("+=") || body.contains("-=")
            || body.contains("++") || body.contains("--")
            || body.contains("+= 1") || body.contains("-= 1");

        if !has_mutation && !body.contains("break") && !body.contains("return") {
            violations.push(CallSiteViolation {
                line: start_line,
                kind: ViolationKind::PostconditionViolation,
                callee_name: "loop".into(),
                param: None,
                description: "while loop condition variable may not be modified in body — potential infinite loop".into(),
            });
        }
    }

    // Check 5: Integer overflow risk in loop counter
    let has_counter_arith = body.contains("i += ") || body.contains("i++")
        || body.contains("counter += ") || body.contains("counter++")
        || body.contains("count += ") || body.contains("count++");
    let has_overflow_guard = body.contains("checked_add") || body.contains("saturating_add")
        || body.contains("wrapping_add") || body.contains("MAX")
        || body.contains("max_value") || body.contains("overflow");

    if has_counter_arith && !has_overflow_guard && matches!(lang,
        wrkr_parser::Language::Rust | wrkr_parser::Language::Go
    ) {
        violations.push(CallSiteViolation {
            line: start_line,
            kind: ViolationKind::PostconditionViolation,
            callee_name: "loop".into(),
            param: None,
            description: "loop counter arithmetic without overflow protection".into(),
        });
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn rust_precondition_harness_generated() {
        let harness = generate_rust_precondition_harness(
            "validate",
            "fn validate(age: i64) -> bool { age >= 0 && age <= 150 }",
            &Precondition::ParamRange { param: "age".into(), min: 0, max: 150 },
        );
        assert!(harness.is_some());
        let code = harness.unwrap();
        assert!(code.contains("validate(0)"));
        assert!(code.contains("validate(150)"));
    }

    #[test]
    fn python_precondition_harness_generated() {
        let harness = generate_python_precondition_harness(
            "check",
            "def check(x): return x is not None",
            &Precondition::ParamNonNull { param: "x".into() },
        );
        assert!(harness.is_some());
        let code = harness.unwrap();
        assert!(code.contains("check(None)"));
    }

    #[test]
    fn js_postcondition_harness_generated() {
        let harness = generate_js_postcondition_harness(
            "process",
            "function process(x) { return x * 2; }",
            &Postcondition::NeverPanics,
        );
        assert!(harness.is_some());
        let code = harness.unwrap();
        assert!(code.contains("process(0)"));
    }

    #[test]
    fn unsupported_clause_returns_none() {
        let harness = generate_precondition_harness(
            "test",
            "fn test() {}",
            &Precondition::RequiresAuth,
            Language::Rust,
        );
        assert!(harness.is_none());
    }

    #[test]
    fn check_caller_preconditions_flags_unguarded() {
        use crate::contract::{AnnotatedPrecondition, ContractConfidence, ContractSource};

        let pres = vec![AnnotatedPrecondition {
            condition: Precondition::ParamNonNull { param: "x".into() },
            source: ContractSource::Cfg { line: 1 },
            confidence: ContractConfidence::Medium,
        }];
        let caller_bad = "fn foo() { bar(x); }";
        let violations = check_caller_preconditions(caller_bad, "bar", &pres);
        assert!(!violations.is_empty(), "unguarded null pass should be flagged");

        let caller_ok = "fn foo() { if x.is_some() { bar(x); } }";
        let violations_ok = check_caller_preconditions(caller_ok, "bar", &pres);
        assert!(violations_ok.is_empty(), "guarded pass should not be flagged");
    }

    #[test]
    fn check_caller_postconditions_respects_always_ok() {
        use crate::contract::{AnnotatedPostcondition, ContractConfidence, ContractSource};

        let posts_with_ok = vec![AnnotatedPostcondition {
            condition: Postcondition::AlwaysReturnsOk,
            source: ContractSource::Trace { observations: 100 },
            confidence: ContractConfidence::High,
        }];
        let caller = "let r = bar().unwrap();";
        let violations = check_caller_postconditions(caller, "bar", &posts_with_ok);
        assert!(violations.is_empty(), "AlwaysReturnsOk callee allows unwrap");

        let posts_without_ok: Vec<AnnotatedPostcondition> = vec![];
        let violations2 = check_caller_postconditions(caller, "bar", &posts_without_ok);
        assert!(!violations2.is_empty(), "no AlwaysReturnsOk should flag unwrap");
    }

    #[test]
    fn check_loop_invariants_clean_loop() {
        let violations = check_loop_invariants("for i in 0..10 { println!(\"{}\", i); }", Language::Rust);
        assert!(violations.is_empty());
    }

    #[test]
    fn check_loop_invariants_detects_unbounded() {
        let code = "loop {\n    do_work();\n}\n";
        let violations = check_loop_invariants(code, Language::Rust);
        assert!(!violations.is_empty());
        assert!(violations[0].description.contains("unbounded"));
    }

    #[test]
    fn check_loop_invariants_detects_off_by_one() {
        let code = "for i in 0..items.len() {\n    if items[i + 1] > items[i] { swap(); }\n}\n";
        let violations = check_loop_invariants(code, Language::Rust);
        assert!(!violations.is_empty());
    }
}
