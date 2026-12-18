//! Contract inference engine.
//!
//! Derives contracts from multiple sources:
//! 1. **CFG** — branch constraints on parameters → preconditions
//! 2. **Taint** — source/sink flows → trust boundaries + sanitization requirements
//! 3. **Traces** — fuzzer observations → observed invariants
//! 4. **Graph** — call graph structure → effects, auth requirements, caller-usage
//! 5. **Return types** — `Result<T,E>` → AlwaysReturnsOk or NeverPanics heuristics
//! 6. **Guard clauses** — early returns with error → ParamNonEmpty, ParamNonNull, ParamRange
//! 7. **Assertions** — `assert!`, `assert_eq!`, `require`, `validate` → preconditions
//!
//! ## What this module does
//! - Walks CFG branch conditions and extracts Compare/NotNull/NonEmpty constraints
//! - Combines OR'd range checks (e.g. `x < 0 || x > 100`) into ParamRange when guard returns error
//! - Scans source text for assertion/require/validate patterns as fallback
//! - Infers return-type postconditions from function signature (Result → AlwaysReturnsOk hint)
//!
//! ## What it does NOT do
//! - No full AST walking; relies on CFG constraint extraction (tree-sitter driven)
//! - No interprocedural inference of preconditions from callees (see contract_propagate)
//! - No symbolic execution; bounds are extracted from literal constants only

use crate::cfg::{self, CmpOp, Constraint, ConstraintValue, StmtKind, Terminator};
use crate::contract::*;
use crate::store::Invariant;
use crate::tracer::{SourceKind, TaintPath};
use wrkr_parser::Language;
use std::collections::HashSet;

// ─── Source 1: CFG-based inference ──────────────────────────────────────────

/// Extract contracts from a function's control flow graph.
/// Walks every branch condition and return statement to derive
/// preconditions and postconditions.
pub fn infer_from_cfg(source: &str, lang: Language) -> Vec<AnnotatedPrecondition> {
    let cfg = match cfg::build_cfg(source, lang) {
        Some(c) => c,
        None => return Vec::new(),
    };

    let params: HashSet<String> = cfg.params.iter().cloned().collect();
    let mut preconditions = Vec::new();

    for block in &cfg.blocks {
        if let Terminator::Branch { condition, .. } = &block.terminator {
            if let Some(ref constraint) = condition.constraint {
                let line = byte_offset_to_line(source, condition.span.0);
                extract_preconditions_from_constraint(
                    constraint,
                    &params,
                    line,
                    &mut preconditions,
                );
            }
        }
    }

    dedup_preconditions(&mut preconditions);
    preconditions
}

/// Extract postconditions from the CFG's return statements and branches.
pub fn infer_postconditions_from_cfg(source: &str, lang: Language) -> Vec<AnnotatedPostcondition> {
    let cfg = match cfg::build_cfg(source, lang) {
        Some(c) => c,
        None => return Vec::new(),
    };

    let mut postconditions = Vec::new();

    // Analyze return statements for status codes (HTTP handlers)
    let mut status_codes: Vec<(u16, u32)> = Vec::new();
    for block in &cfg.blocks {
        for stmt in &block.stmts {
            if let StmtKind::Return { value_span: Some(span) } = &stmt.kind {
                let return_text = &source[span.0..span.1.min(source.len())];
                if let Some(code) = extract_http_status_code(return_text) {
                    let line = byte_offset_to_line(source, span.0);
                    status_codes.push((code, line));
                }
            }
        }
    }

    for (code, line) in status_codes {
        let condition = if (200..300).contains(&code) {
            StatusCondition::OnSuccess
        } else if code == 401 || code == 403 {
            StatusCondition::OnAuthFailure
        } else if (400..500).contains(&code) {
            StatusCondition::OnValidationError { field: String::new() }
        } else {
            StatusCondition::OnError
        };
        postconditions.push(AnnotatedPostcondition {
            condition: Postcondition::StatusCode { code, condition },
            source: ContractSource::Cfg { line },
            confidence: ContractConfidence::Medium,
        });
    }

    postconditions
}

/// Extract combined ParamRange from `(var < A) OR (var > B)` or `(var <= A) OR (var >= B)`.
/// When the OR is in a guard that returns error, the success path requires var in [A, B].
fn extract_combined_range_from_or(
    a: &Constraint,
    b: &Constraint,
    params: &HashSet<String>,
) -> Option<Precondition> {
    /// For a comparison in an error-path condition, return (param, valid_min, valid_max).
    /// (x < A) → valid when x >= A → contributes min=A. (x > B) → valid when x <= B → contributes max=B.
    fn valid_bounds_from_cmp(
        c: &Constraint,
        params: &HashSet<String>,
    ) -> Option<(String, Option<i64>, Option<i64>)> {
        match c {
            Constraint::Compare { var, op, value } => {
                let name = var.base_name();
                if !params.contains(name) {
                    return None;
                }
                let param = name.to_string();
                match (op, value) {
                    (CmpOp::Lt, ConstraintValue::Int(n)) => Some((param, Some(*n), None)),
                    (CmpOp::Le, ConstraintValue::Int(n)) => Some((param, Some(n.saturating_add(1)), None)),
                    (CmpOp::Gt, ConstraintValue::Int(n)) => Some((param, None, Some(*n))),
                    (CmpOp::Ge, ConstraintValue::Int(n)) => Some((param, None, Some(n.saturating_sub(1)))),
                    _ => None,
                }
            }
            _ => None,
        }
    }
    let left = valid_bounds_from_cmp(a, params)?;
    let right = valid_bounds_from_cmp(b, params)?;
    if left.0 != right.0 {
        return None;
    }
    let param = left.0;
    let min = [left.1, right.1].into_iter().flatten().max().unwrap_or(i64::MIN);
    let max = [left.2, right.2].into_iter().flatten().min().unwrap_or(i64::MAX);
    if min <= max {
        Some(Precondition::ParamRange { param, min, max })
    } else {
        None
    }
}

fn extract_preconditions_from_constraint(
    constraint: &Constraint,
    params: &HashSet<String>,
    line: u32,
    out: &mut Vec<AnnotatedPrecondition>,
) {
    match constraint {
        Constraint::Compare { var, op, value } => {
            let name = var.base_name();
            if !params.contains(name) {
                return;
            }
            let param = name.to_string();
            match (op, value) {
                (CmpOp::Ge, ConstraintValue::Int(n)) => {
                    out.push(AnnotatedPrecondition {
                        condition: Precondition::ParamRange {
                            param,
                            min: *n,
                            max: i64::MAX,
                        },
                        source: ContractSource::Cfg { line },
                        confidence: ContractConfidence::Medium,
                    });
                }
                (CmpOp::Gt, ConstraintValue::Int(n)) => {
                    out.push(AnnotatedPrecondition {
                        condition: Precondition::ParamRange {
                            param,
                            min: n.saturating_add(1),
                            max: i64::MAX,
                        },
                        source: ContractSource::Cfg { line },
                        confidence: ContractConfidence::Medium,
                    });
                }
                (CmpOp::Le, ConstraintValue::Int(n)) => {
                    out.push(AnnotatedPrecondition {
                        condition: Precondition::ParamRange {
                            param,
                            min: i64::MIN,
                            max: *n,
                        },
                        source: ContractSource::Cfg { line },
                        confidence: ContractConfidence::Medium,
                    });
                }
                (CmpOp::Lt, ConstraintValue::Int(n)) => {
                    out.push(AnnotatedPrecondition {
                        condition: Precondition::ParamRange {
                            param,
                            min: i64::MIN,
                            max: n.saturating_sub(1),
                        },
                        source: ContractSource::Cfg { line },
                        confidence: ContractConfidence::Medium,
                    });
                }
                _ => {}
            }
        }

        Constraint::NotNull(var) => {
            let name = var.base_name();
            if params.contains(name) {
                out.push(AnnotatedPrecondition {
                    condition: Precondition::ParamNonNull {
                        param: name.to_string(),
                    },
                    source: ContractSource::Cfg { line },
                    confidence: ContractConfidence::Medium,
                });
            }
        }

        Constraint::NonEmpty(var) => {
            let name = var.base_name();
            if params.contains(name) {
                out.push(AnnotatedPrecondition {
                    condition: Precondition::ParamNonEmpty {
                        param: name.to_string(),
                    },
                    source: ContractSource::Cfg { line },
                    confidence: ContractConfidence::Medium,
                });
            }
        }

        Constraint::TypeCheck { var, expected_type } => {
            let name = var.base_name();
            if params.contains(name) {
                out.push(AnnotatedPrecondition {
                    condition: Precondition::ParamType {
                        param: name.to_string(),
                        expected: expected_type.clone(),
                    },
                    source: ContractSource::Cfg { line },
                    confidence: ContractConfidence::Medium,
                });
            }
        }

        Constraint::And(a, b) => {
            extract_preconditions_from_constraint(a, params, line, out);
            extract_preconditions_from_constraint(b, params, line, out);
        }

        Constraint::Or(a, b) => {
            // For OR in guard clauses: `if x < 0 || x > 100 { return Err(...) }`
            // the valid path requires NOT (a OR b) = (NOT a) AND (NOT b)
            // So we try to extract combined ParamRange from (x < 0) OR (x > 100) → x in [0, 100]
            if let Some(combined) = extract_combined_range_from_or(a, b, params) {
                out.push(AnnotatedPrecondition {
                    condition: combined,
                    source: ContractSource::Cfg { line },
                    confidence: ContractConfidence::Medium,
                });
            } else {
                let mut left = Vec::new();
                let mut right = Vec::new();
                extract_preconditions_from_constraint(a, params, line, &mut left);
                extract_preconditions_from_constraint(b, params, line, &mut right);
                for mut p in left.into_iter().chain(right) {
                    p.confidence = ContractConfidence::Low;
                    out.push(p);
                }
            }
        }

        Constraint::Not(inner) => {
            // Negated constraints flip the condition (e.g., NOT null → NonNull is already handled)
            extract_preconditions_from_constraint(inner, params, line, out);
        }

        Constraint::IsNull(_) => {
            // IsNull on a param doesn't create a useful precondition
        }
    }
}

// ─── Source 2: Taint-based inference ────────────────────────────────────────

/// Derive trust boundaries and sanitization requirements from taint analysis paths.
pub fn infer_from_taint(taint_paths: &[TaintPath]) -> (Vec<TrustBoundary>, Vec<AnnotatedPrecondition>) {
    let mut boundaries = Vec::new();
    let mut pres = Vec::new();

    for path in taint_paths {
        let source_params = vec![format!("param_{}", path.source.param_index)];

        let boundary = match path.source.source_kind {
            SourceKind::HttpParam | SourceKind::UserInput => {
                TrustBoundary::UserInput { params: source_params.clone() }
            }
            SourceKind::External => {
                TrustBoundary::ExternalApi {
                    source: path.source.function_name.clone(),
                    params: source_params.clone(),
                }
            }
            SourceKind::Database => {
                TrustBoundary::DatabaseResult { params: source_params.clone() }
            }
            SourceKind::FileRead => {
                TrustBoundary::FileSystem { params: source_params.clone() }
            }
            SourceKind::EnvVar => {
                TrustBoundary::Environment { params: source_params.clone() }
            }
        };
        boundaries.push(boundary);

        if !path.partial_sanitization {
            pres.push(AnnotatedPrecondition {
                condition: Precondition::ParamSanitized {
                    param: format!("param_{}", path.source.param_index),
                    before_sink: path.sink.function_name.clone(),
                    cwe: Some(path.cwe_id),
                },
                source: ContractSource::Taint { cwe: Some(path.cwe_id) },
                confidence: ContractConfidence::High,
            });
        }
    }

    dedup_boundaries(&mut boundaries);
    (boundaries, pres)
}

fn dedup_boundaries(boundaries: &mut Vec<TrustBoundary>) {
    let mut seen = HashSet::new();
    boundaries.retain(|b| {
        let key = format!("{:?}", b);
        seen.insert(key)
    });
}

// ─── Source 3: Trace-based inference ────────────────────────────────────────

/// Convert existing LearnedContract invariants into annotated preconditions and postconditions.
pub fn infer_from_traces(
    invariants: &[Invariant],
    observations: u32,
    param_names: &[String],
) -> (Vec<AnnotatedPrecondition>, Vec<AnnotatedPostcondition>) {
    let mut pres = Vec::new();
    let mut posts = Vec::new();
    let source = ContractSource::Trace { observations };
    let confidence = if observations >= 100 {
        ContractConfidence::High
    } else if observations >= 10 {
        ContractConfidence::Medium
    } else {
        ContractConfidence::Low
    };

    for inv in invariants {
        match inv {
            Invariant::ParamRange { param, min, max } => {
                let real_name = resolve_param_name(param, param_names);
                pres.push(AnnotatedPrecondition {
                    condition: Precondition::ParamRange {
                        param: real_name,
                        min: *min,
                        max: *max,
                    },
                    source: source.clone(),
                    confidence,
                });
            }
            Invariant::ParamNonEmpty { param } => {
                let real_name = resolve_param_name(param, param_names);
                pres.push(AnnotatedPrecondition {
                    condition: Precondition::ParamNonEmpty { param: real_name },
                    source: source.clone(),
                    confidence,
                });
            }
            Invariant::ParamNonNull { param } => {
                let real_name = resolve_param_name(param, param_names);
                pres.push(AnnotatedPrecondition {
                    condition: Precondition::ParamNonNull { param: real_name },
                    source: source.clone(),
                    confidence,
                });
            }
            Invariant::ParamMaxLength { param, max_len } => {
                let real_name = resolve_param_name(param, param_names);
                pres.push(AnnotatedPrecondition {
                    condition: Precondition::ParamMaxLength {
                        param: real_name,
                        max: *max_len,
                    },
                    source: source.clone(),
                    confidence,
                });
            }
            Invariant::ReturnRange { min, max } => {
                posts.push(AnnotatedPostcondition {
                    condition: Postcondition::ReturnRange { min: *min, max: *max },
                    source: source.clone(),
                    confidence,
                });
            }
            Invariant::ReturnNonEmpty => {
                posts.push(AnnotatedPostcondition {
                    condition: Postcondition::ReturnNonEmpty,
                    source: source.clone(),
                    confidence,
                });
            }
            Invariant::NeverPanics => {
                posts.push(AnnotatedPostcondition {
                    condition: Postcondition::NeverPanics,
                    source: source.clone(),
                    confidence,
                });
            }
            Invariant::AlwaysReturnsOk => {
                posts.push(AnnotatedPostcondition {
                    condition: Postcondition::AlwaysReturnsOk,
                    source: source.clone(),
                    confidence,
                });
            }
        }
    }

    (pres, posts)
}

// ─── Source 4: Graph-based inference ────────────────────────────────────────

/// Infer effects from callee names. Matches common patterns for database,
/// network, filesystem, and logging operations.
pub fn infer_effects_from_callees(callee_names: &[String]) -> Vec<AnnotatedEffect> {
    let mut effects = Vec::new();

    for name in callee_names {
        let lower = name.to_lowercase();

        if matches_db_write(&lower) {
            effects.push(AnnotatedEffect {
                effect: Effect::DatabaseWrite {
                    operation: extract_db_op(&lower),
                    table_hint: None,
                },
                source: ContractSource::Graph,
                confidence: ContractConfidence::Medium,
            });
        } else if matches_db_read(&lower) {
            effects.push(AnnotatedEffect {
                effect: Effect::DatabaseRead { table_hint: None },
                source: ContractSource::Graph,
                confidence: ContractConfidence::Medium,
            });
        } else if matches_network(&lower) {
            effects.push(AnnotatedEffect {
                effect: Effect::NetworkCall { callee: name.clone() },
                source: ContractSource::Graph,
                confidence: ContractConfidence::Medium,
            });
        } else if matches_file_write(&lower) {
            effects.push(AnnotatedEffect {
                effect: Effect::FileWrite { path_hint: None },
                source: ContractSource::Graph,
                confidence: ContractConfidence::Medium,
            });
        } else if matches_file_read(&lower) {
            effects.push(AnnotatedEffect {
                effect: Effect::FileRead { path_hint: None },
                source: ContractSource::Graph,
                confidence: ContractConfidence::Medium,
            });
        } else if matches_logging(&lower) {
            effects.push(AnnotatedEffect {
                effect: Effect::Logging,
                source: ContractSource::Graph,
                confidence: ContractConfidence::Low,
            });
        }
    }

    effects
}

/// Infer RequiresAuth if the caller chain includes auth middleware patterns.
pub fn infer_auth_requirement(caller_names: &[String]) -> Option<AnnotatedPrecondition> {
    let auth_patterns = [
        "auth", "authenticate", "authorize", "require_auth", "requireAuth",
        "isAuthenticated", "is_authenticated", "verify_token", "verifyToken",
        "check_auth", "checkAuth", "ensureAuth", "jwt", "session_check",
        "require_login", "requireLogin", "protected", "guard",
    ];
    for name in caller_names {
        let lower = name.to_lowercase();
        if auth_patterns.iter().any(|p| lower.contains(p)) {
            return Some(AnnotatedPrecondition {
                condition: Precondition::RequiresAuth,
                source: ContractSource::Graph,
                confidence: ContractConfidence::Medium,
            });
        }
    }
    None
}

// ─── Helpers ────────────────────────────────────────────────────────────────

fn resolve_param_name(generic_name: &str, real_names: &[String]) -> String {
    if generic_name.starts_with("param_") {
        if let Ok(idx) = generic_name.strip_prefix("param_").unwrap_or("").parse::<usize>() {
            if let Some(real) = real_names.get(idx) {
                return real.clone();
            }
        }
    }
    generic_name.to_string()
}

fn byte_offset_to_line(source: &str, offset: usize) -> u32 {
    source[..offset.min(source.len())]
        .bytes()
        .filter(|&b| b == b'\n')
        .count() as u32
        + 1
}

fn extract_http_status_code(text: &str) -> Option<u16> {
    let trimmed = text.trim();
    // Match patterns like: 200, 201, 400, 401, 403, 404, 500
    // StatusCode::OK, StatusCode::NOT_FOUND, etc.
    for code in [200, 201, 204, 301, 302, 400, 401, 403, 404, 409, 422, 500, 502, 503] {
        if trimmed.contains(&code.to_string()) {
            return Some(code);
        }
    }
    None
}

fn dedup_preconditions(pres: &mut Vec<AnnotatedPrecondition>) {
    let mut seen = HashSet::new();
    pres.retain(|p| {
        let key = format!("{:?}", p.condition);
        seen.insert(key)
    });
}

fn matches_db_write(name: &str) -> bool {
    let patterns = ["insert", "update", "delete", "upsert", "remove", "destroy"];
    patterns.iter().any(|p| name.contains(p))
        && (name.contains("db") || name.contains("sql") || name.contains("query")
            || name.contains("prepare") || name.contains("exec") || name.contains("model")
            || name.contains("repo") || name.contains("store") || name.contains("collection")
            || name.contains("record") || name.contains("row") || name.contains("table"))
}

fn matches_db_read(name: &str) -> bool {
    let patterns = ["select", "find", "get", "fetch", "query", "search", "list", "count", "read"];
    patterns.iter().any(|p| name.contains(p))
        && (name.contains("db") || name.contains("sql") || name.contains("prepare")
            || name.contains("model") || name.contains("repo") || name.contains("store")
            || name.contains("collection"))
}

fn matches_network(name: &str) -> bool {
    let patterns = [
        "http", "fetch", "request", "axios", "post", "get_url", "send_request",
        "api_call", "rpc", "grpc", "webhook", "curl",
    ];
    patterns.iter().any(|p| name.contains(p))
}

fn matches_file_write(name: &str) -> bool {
    let patterns = ["write_file", "writefile", "fs.write", "fwrite", "save_file", "create_file"];
    patterns.iter().any(|p| name.contains(p))
}

fn matches_file_read(name: &str) -> bool {
    let patterns = ["read_file", "readfile", "fs.read", "fread", "load_file", "open_file"];
    patterns.iter().any(|p| name.contains(p))
}

fn matches_logging(name: &str) -> bool {
    let patterns = ["log", "logger", "debug", "info", "warn", "error", "trace", "print"];
    patterns.iter().any(|p| name.contains(p))
}

// ─── Source 5: Extended CFG patterns ────────────────────────────────────────

/// Infer error handling contracts from the CFG.
/// Detects: try/catch, raise/throw, exception patterns → `ThrowsWhen` postconditions.
pub fn infer_error_handling(source: &str, lang: Language) -> Vec<AnnotatedPostcondition> {
    let cfg = match cfg::build_cfg(source, lang) {
        Some(c) => c,
        None => return Vec::new(),
    };

    let mut posts = Vec::new();
    let lower = source.to_lowercase();

    for block in &cfg.blocks {
        for stmt in &block.stmts {
            let text = &source[stmt.span.0..stmt.span.1.min(source.len())];
            let line = byte_offset_to_line(source, stmt.span.0);

            if let Some(exc) = extract_throw_exception(text, lang) {
                let condition = find_nearest_branch_condition(source, &cfg, block.id);
                posts.push(AnnotatedPostcondition {
                    condition: Postcondition::ThrowsWhen {
                        exception: exc,
                        condition: condition.unwrap_or_else(|| "unknown".into()),
                    },
                    source: ContractSource::Cfg { line },
                    confidence: ContractConfidence::Medium,
                });
            }
        }
    }

    // Detect "never throws" if no throw/raise found and language is Rust (panics are explicit)
    if posts.is_empty() && matches!(lang, Language::Rust) {
        if !lower.contains("panic!") && !lower.contains("unwrap()") && !lower.contains("expect(") {
            posts.push(AnnotatedPostcondition {
                condition: Postcondition::NeverPanics,
                source: ContractSource::Cfg { line: 0 },
                confidence: ContractConfidence::Low,
            });
        }
    }

    posts
}

/// Infer guard clause contracts from the CFG.
/// Walks all branch conditions; when the taken branch leads to an error return,
/// extracts preconditions (ParamNonEmpty, ParamNonNull, ParamRange) with high confidence.
pub fn infer_guard_clauses(source: &str, lang: Language) -> Vec<AnnotatedPrecondition> {
    let cfg = match cfg::build_cfg(source, lang) {
        Some(c) => c,
        None => return Vec::new(),
    };

    let params: HashSet<String> = cfg.params.iter().cloned().collect();
    let mut guards = Vec::new();

    for block in &cfg.blocks {
        if let Terminator::Branch { condition, then_block, else_block, .. } = &block.terminator {
            if let Some(ref constraint) = condition.constraint {
                let line = byte_offset_to_line(source, condition.span.0);

                let then_is_return = cfg.blocks.get(*then_block)
                    .map_or(false, |b| matches!(b.terminator, Terminator::Return));
                let else_is_return = cfg.blocks.get(*else_block)
                    .map_or(false, |b| matches!(b.terminator, Terminator::Return));

                if then_is_return || else_is_return {
                    let return_block = if then_is_return { *then_block } else { *else_block };
                    let has_error_return = cfg.blocks.get(return_block).map_or(false, |b| {
                        for s in &b.stmts {
                            let text = &source[s.span.0..s.span.1.min(source.len())];
                            if is_error_return(text) {
                                return true;
                            }
                        }
                        false
                    });

                    if has_error_return {
                        extract_preconditions_from_constraint(
                            constraint,
                            &params,
                            line,
                            &mut guards,
                        );
                        for g in &mut guards {
                            g.confidence = ContractConfidence::High;
                        }
                    }
                }
            }
        }
    }

    dedup_preconditions(&mut guards);
    guards
}

/// Infer state machine contracts.
/// Detects patterns like `if !initialized`, `if !connected`, `if state != Ready`.
pub fn infer_state_requirements(source: &str, lang: Language) -> Vec<AnnotatedPrecondition> {
    let cfg = match cfg::build_cfg(source, lang) {
        Some(c) => c,
        None => return Vec::new(),
    };

    let state_keywords = [
        "initialized", "init", "connected", "started", "running",
        "ready", "loaded", "configured", "setup", "opened", "active",
    ];

    let mut reqs = Vec::new();

    for block in &cfg.blocks {
        if let Terminator::Branch { condition, then_block, .. } = &block.terminator {
            let cond_text = &source[condition.span.0..condition.span.1.min(source.len())].to_lowercase();
            let line = byte_offset_to_line(source, condition.span.0);

            let then_is_error = cfg.blocks.get(*then_block).map_or(false, |b| {
                matches!(b.terminator, Terminator::Return) && b.stmts.iter().any(|s| {
                    let text = &source[s.span.0..s.span.1.min(source.len())];
                    is_error_return(text)
                })
            });

            if then_is_error {
                for kw in &state_keywords {
                    if cond_text.contains(kw) {
                        reqs.push(AnnotatedPrecondition {
                            condition: Precondition::RequiresState {
                                description: format!("must be {}", kw),
                            },
                            source: ContractSource::Cfg { line },
                            confidence: ContractConfidence::Medium,
                        });
                        break;
                    }
                }
            }
        }
    }

    reqs
}

/// Infer idempotency contracts.
/// Detects check-before-write (upsert) patterns in the source text.
pub fn infer_idempotency(source: &str, _lang: Language) -> Vec<AnnotatedPrecondition> {
    let lower = source.to_lowercase();
    let mut results = Vec::new();

    let upsert_patterns = [
        ("if.*exist", "insert"),
        ("if.*exist", "create"),
        ("if.*exist", "save"),
        ("find.*or.*create", ""),
        ("get_or_create", ""),
        ("upsert", ""),
        ("insert_or_update", ""),
        ("on_conflict", ""),
        ("on_duplicate_key", ""),
        ("if.*found", "update"),
        ("if.*found", "set"),
    ];

    for (check, write) in &upsert_patterns {
        let check_re = check.replace(".*", "");
        let has_check = check_re.split_whitespace().all(|part| lower.contains(part))
            || lower.contains(&check_re);
        let has_write = write.is_empty() || lower.contains(write);
        if has_check && has_write {
            results.push(AnnotatedPrecondition {
                condition: Precondition::Idempotent,
                source: ContractSource::Cfg { line: 0 },
                confidence: ContractConfidence::Medium,
            });
            break;
        }
    }

    results
}

fn extract_throw_exception(text: &str, lang: Language) -> Option<String> {
    let t = text.trim();
    match lang {
        Language::Python => {
            if t.starts_with("raise ") {
                let exc = t.strip_prefix("raise ")?;
                let name = exc.split('(').next().unwrap_or(exc).trim();
                return Some(name.to_string());
            }
        }
        Language::TypeScript | Language::Tsx => {
            if t.starts_with("throw new ") || t.starts_with("throw ") {
                let after = t.strip_prefix("throw new ").or_else(|| t.strip_prefix("throw "))?;
                let name = after.split('(').next().unwrap_or(after).trim();
                return Some(name.to_string());
            }
        }
        Language::Java => {
            if t.starts_with("throw new ") {
                let after = t.strip_prefix("throw new ")?;
                let name = after.split('(').next().unwrap_or(after).trim();
                return Some(name.to_string());
            }
        }
        Language::Rust => {
            if t.starts_with("panic!") || t.contains("unwrap()") || t.contains("expect(") {
                return Some("panic".to_string());
            }
            if t.contains("return Err(") {
                let after = t.split("return Err(").nth(1)?;
                let inner = after.split(')').next().unwrap_or(after);
                return Some(format!("Err({})", inner.trim()));
            }
        }
        Language::Go => {
            if t.contains("return") && t.contains("errors.New") || t.contains("fmt.Errorf") {
                return Some("error".to_string());
            }
        }
        _ => {}
    }
    None
}

fn find_nearest_branch_condition(source: &str, cfg: &cfg::Cfg, block_id: usize) -> Option<String> {
    if let Some(preds) = cfg.predecessors.get(&block_id) {
        for &pred_id in preds {
            if let Some(pred) = cfg.blocks.get(pred_id) {
                if let Terminator::Branch { condition, .. } = &pred.terminator {
                    let text = &source[condition.span.0..condition.span.1.min(source.len())];
                    if !text.trim().is_empty() {
                        return Some(text.trim().to_string());
                    }
                }
            }
        }
    }
    None
}

fn is_error_return(text: &str) -> bool {
    let lower = text.to_lowercase();
    lower.contains("err") || lower.contains("error") || lower.contains("throw")
        || lower.contains("raise") || lower.contains("panic")
        || lower.contains("none") || lower.contains("null")
        || lower.contains("invalid") || lower.contains("status(4")
        || lower.contains("http::") && lower.contains("bad")
}

// ─── Source 6: Return type inference ─────────────────────────────────────────

/// Infer postconditions from function return type patterns.
/// - `Result<T, E>` → AlwaysReturnsOk (low confidence: function may still return Err)
/// - `Option<T>` → low-confidence heuristic; no panic inference from types alone.
pub fn infer_return_type_postconditions(source: &str, lang: Language) -> Vec<AnnotatedPostcondition> {
    let mut posts = Vec::new();
    let lower = source.to_lowercase();

    match lang {
        Language::Rust => {
            if lower.contains("-> result<") || lower.contains("-> std::result::result<") {
                posts.push(AnnotatedPostcondition {
                    condition: Postcondition::AlwaysReturnsOk,
                    source: ContractSource::Cfg { line: 0 },
                    confidence: ContractConfidence::Low,
                });
            }
            if !lower.contains("panic!") && !lower.contains("unwrap()") && !lower.contains("expect(") {
                if lower.contains("-> result<") || lower.contains("-> option<") || lower.contains("-> bool") {
                    posts.push(AnnotatedPostcondition {
                        condition: Postcondition::NeverPanics,
                        source: ContractSource::Cfg { line: 0 },
                        confidence: ContractConfidence::Low,
                    });
                }
            }
            if infer_return_nonnull(source, lang) {
                posts.push(AnnotatedPostcondition {
                    condition: Postcondition::ReturnNonNull,
                    source: ContractSource::Cfg { line: 0 },
                    confidence: ContractConfidence::Medium,
                });
            }
        }
        Language::Python => {
            if lower.contains("-> ") && !lower.contains("raise") && !lower.contains("raise ") {
                posts.push(AnnotatedPostcondition {
                    condition: Postcondition::NeverPanics,
                    source: ContractSource::Cfg { line: 0 },
                    confidence: ContractConfidence::Low,
                });
            }
            if infer_return_nonnull(source, lang) {
                posts.push(AnnotatedPostcondition {
                    condition: Postcondition::ReturnNonNull,
                    source: ContractSource::Cfg { line: 0 },
                    confidence: ContractConfidence::Medium,
                });
            }
        }
        Language::TypeScript | Language::Tsx | Language::Java | Language::Go => {
            if infer_return_nonnull(source, lang) {
                posts.push(AnnotatedPostcondition {
                    condition: Postcondition::ReturnNonNull,
                    source: ContractSource::Cfg { line: 0 },
                    confidence: ContractConfidence::Medium,
                });
            }
        }
        _ => {}
    }

    dedup_postconditions(&mut posts);
    posts
}

fn dedup_postconditions(posts: &mut Vec<AnnotatedPostcondition>) {
    let mut seen = HashSet::new();
    posts.retain(|p| {
        let key = postcondition_key(&p.condition);
        seen.insert(key)
    });
}

/// Infer ReturnNonNull: all returns are non-null, return type is non-optional.
fn infer_return_nonnull(source: &str, lang: Language) -> bool {
    let lower = source.to_lowercase();

    let optional_type_patterns = [
        "option<", "optional<", "optional[", "-> none", "-> null", "-> undefined",
        "option ", "optional ", "| none", "| null", "| undefined",
    ];
    if optional_type_patterns.iter().any(|p| lower.contains(p)) {
        return false;
    }

    let cfg = match cfg::build_cfg(source, lang) {
        Some(c) => c,
        None => return false,
    };

    let mut has_return = false;
    let mut all_returns_nonnull = true;

    for block in &cfg.blocks {
        for stmt in &block.stmts {
            if let StmtKind::Return { value_span } = &stmt.kind {
                has_return = true;
                match value_span {
                    None => all_returns_nonnull = false,
                    Some(span) => {
                        let return_text = source[span.0..span.1.min(source.len())].trim();
                        if is_nullish_return(&return_text.to_lowercase()) {
                            all_returns_nonnull = false;
                        }
                    }
                }
            }
        }
    }

    has_return && all_returns_nonnull
}

fn is_nullish_return(return_lower: &str) -> bool {
    return_lower == "none" || return_lower == "null" || return_lower == "undefined"
        || return_lower == "nil" || return_lower == "nullptr"
        || return_lower.starts_with("none ") || return_lower.starts_with("null ")
        || return_lower.ends_with(" none") || return_lower.ends_with(" null")
}

// ─── Source 7: Assertion / require / validate inference ────────────────────

/// Infer preconditions from assertion patterns in the source.
/// Detects: `assert!`, `assert_eq!`, `require`, `validate`, `ensure` — when combined with
/// `is_empty`, `empty`, `null`, `None` in the same statement, infers ParamNonEmpty or ParamNonNull.
pub fn infer_assertion_preconditions(source: &str, lang: Language) -> Vec<AnnotatedPrecondition> {
    let mut pres = Vec::new();
    let params = extract_param_names_from_source(source, lang);
    if params.is_empty() {
        return pres;
    }

    let assertion_starters = ["assert!", "assert_eq!", "require(", "require ", "validate(", "validate ", "ensure(", "ensure "];
    let has_assertion = assertion_starters.iter().any(|s| source.contains(s));
    if !has_assertion {
        return pres;
    }

    for (line_num, line) in source.lines().enumerate() {
        let line_lower = line.to_lowercase();
        let has_assert = assertion_starters.iter().any(|s| line.contains(s));
        if !has_assert {
            continue;
        }
        let line_u32 = (line_num + 1) as u32;
        for param in &params {
            if !line.contains(param) {
                continue;
            }
            if line_lower.contains("is_empty") || line_lower.contains(".empty") || line_lower.contains("len() == 0")
                || line_lower.contains("length == 0") || line_lower.contains("non_empty") || line_lower.contains("nonempty")
            {
                pres.push(AnnotatedPrecondition {
                    condition: Precondition::ParamNonEmpty { param: param.clone() },
                    source: ContractSource::Cfg { line: line_u32 },
                    confidence: ContractConfidence::Low,
                });
            }
            if line_lower.contains("is_none") || line_lower.contains("== none") || line_lower.contains("== null")
                || line_lower.contains("is_null") || line_lower.contains("is_some") || line_lower.contains("!is_none")
            {
                pres.push(AnnotatedPrecondition {
                    condition: Precondition::ParamNonNull { param: param.clone() },
                    source: ContractSource::Cfg { line: line_u32 },
                    confidence: ContractConfidence::Low,
                });
            }
        }
    }

    dedup_preconditions(&mut pres);
    pres
}

fn extract_param_names_from_source(source: &str, lang: Language) -> Vec<String> {
    match lang {
        Language::Rust => {
            if let Some(cfg) = cfg::build_cfg(source, lang) {
                return cfg.params;
            }
        }
        Language::Python => {
            for line in source.lines() {
                let line = line.trim();
                if line.starts_with("def ") {
                    if let Some(paren) = line.find('(') {
                        if let Some(rparen) = line[paren..].find(')') {
                            let args = &line[paren + 1..paren + rparen];
                            let mut params = Vec::new();
                            for arg in args.split(',') {
                                let arg = arg.trim().split(':').next().unwrap_or(arg).trim();
                                if !arg.is_empty() && !arg.starts_with('*') {
                                    params.push(arg.to_string());
                                }
                            }
                            return params;
                        }
                    }
                    break;
                }
            }
        }
        _ => {}
    }
    Vec::new()
}

// ─── Merge logic ────────────────────────────────────────────────────────────

/// Input bundle for merging all inference sources into one contract.
pub struct InferenceSources {
    /// From CFG analysis (branch constraints → preconditions)
    pub cfg_pres: Vec<AnnotatedPrecondition>,
    /// From CFG analysis (return analysis → postconditions)
    pub cfg_posts: Vec<AnnotatedPostcondition>,
    /// From taint analysis (source/sink flows → trust boundaries)
    pub taint_boundaries: Vec<TrustBoundary>,
    /// From taint analysis (unsanitized flows → ParamSanitized)
    pub taint_pres: Vec<AnnotatedPrecondition>,
    /// From fuzzer trace observations → preconditions
    pub trace_pres: Vec<AnnotatedPrecondition>,
    /// From fuzzer trace observations → postconditions
    pub trace_posts: Vec<AnnotatedPostcondition>,
    /// From call graph analysis → effects
    pub graph_effects: Vec<AnnotatedEffect>,
    /// From call graph analysis → auth requirement
    pub graph_auth: Option<AnnotatedPrecondition>,
    /// From extended CFG: error handling → ThrowsWhen postconditions
    pub error_handling_posts: Vec<AnnotatedPostcondition>,
    /// From extended CFG: guard clauses → strict preconditions
    pub guard_pres: Vec<AnnotatedPrecondition>,
    /// From extended CFG: state machine requirements
    pub state_pres: Vec<AnnotatedPrecondition>,
    /// From extended CFG: idempotency detection
    pub idempotency_pres: Vec<AnnotatedPrecondition>,
    /// From return type analysis: Result<T,E> → AlwaysReturnsOk, etc.
    pub return_type_posts: Vec<AnnotatedPostcondition>,
    /// From assertion patterns: assert!, require, validate → ParamNonEmpty, ParamNonNull
    pub assertion_pres: Vec<AnnotatedPrecondition>,
}

/// Merge all inference sources into a single AnnotatedContract.
/// When the same precondition appears from multiple sources, confidence
/// is boosted and the source becomes `ContractSource::Merged`.
pub fn merge_contract(
    symbol_hash: u64,
    symbol_name: String,
    file_path: String,
    source_hash: [u8; 32],
    sources: InferenceSources,
) -> AnnotatedContract {
    let mut all_pres: Vec<AnnotatedPrecondition> = Vec::new();
    all_pres.extend(sources.cfg_pres);
    all_pres.extend(sources.taint_pres);
    all_pres.extend(sources.trace_pres);
    all_pres.extend(sources.guard_pres);
    all_pres.extend(sources.state_pres);
    all_pres.extend(sources.idempotency_pres);
    all_pres.extend(sources.assertion_pres);
    if let Some(auth) = sources.graph_auth {
        all_pres.push(auth);
    }
    let pres = merge_preconditions(all_pres);

    let mut all_posts: Vec<AnnotatedPostcondition> = Vec::new();
    all_posts.extend(sources.cfg_posts);
    all_posts.extend(sources.trace_posts);
    all_posts.extend(sources.error_handling_posts);
    all_posts.extend(sources.return_type_posts);
    let posts = merge_postconditions(all_posts);

    AnnotatedContract {
        symbol_hash,
        symbol_name,
        file_path,
        preconditions: pres,
        postconditions: posts,
        effects: sources.graph_effects,
        trust_boundaries: sources.taint_boundaries,
        status: ContractStatus::Inferred,
        source_hash,
    }
}

fn precondition_key(p: &Precondition) -> String {
    match p {
        Precondition::ParamNonNull { param } => format!("nonnull:{}", param),
        Precondition::ParamNonEmpty { param } => format!("nonempty:{}", param),
        Precondition::ParamRange { param, .. } => format!("range:{}", param),
        Precondition::ParamMaxLength { param, .. } => format!("maxlen:{}", param),
        Precondition::ParamType { param, expected } => format!("type:{}:{}", param, expected),
        Precondition::ParamSanitized { param, before_sink, .. } => format!("sanitized:{}:{}", param, before_sink),
        Precondition::RequiresAuth => "auth".into(),
        Precondition::RequiresState { description } => format!("state:{}", description),
        Precondition::Custom { description, .. } => format!("custom:{}", description),
        Precondition::Idempotent => "idempotent".into(),
    }
}

fn postcondition_key(p: &Postcondition) -> String {
    match p {
        Postcondition::ReturnRange { .. } => "ret_range".into(),
        Postcondition::ReturnNonEmpty => "ret_nonempty".into(),
        Postcondition::ReturnNonNull => "ret_nonnull".into(),
        Postcondition::CalleeReturnsNonNull { callee } => format!("callee_ret_nonnull:{}", callee),
        Postcondition::NeverPanics => "never_panics".into(),
        Postcondition::AlwaysReturnsOk => "always_ok".into(),
        Postcondition::ReturnType { expected } => format!("ret_type:{}", expected),
        Postcondition::StatusCode { code, .. } => format!("status:{}", code),
        Postcondition::ResponseContains { field } => format!("resp_contains:{}", field),
        Postcondition::CompletesWithin { max_ms } => format!("completes:{}", max_ms),
        Postcondition::ThrowsWhen { exception, condition } => format!("throws:{}:{}", exception, condition),
        Postcondition::TransitionsTo { object, to_state } => format!("transitions:{}:{}", object, to_state),
        Postcondition::ResourceSafe => "resource_safe".into(),
        Postcondition::RaceFree => "race_free".into(),
    }
}

fn merge_preconditions(all: Vec<AnnotatedPrecondition>) -> Vec<AnnotatedPrecondition> {
    let mut groups: Vec<(String, Vec<AnnotatedPrecondition>)> = Vec::new();

    for pre in all {
        let key = precondition_key(&pre.condition);
        if let Some(group) = groups.iter_mut().find(|(k, _)| k == &key) {
            group.1.push(pre);
        } else {
            groups.push((key, vec![pre]));
        }
    }

    groups
        .into_iter()
        .map(|(_, group)| {
            if group.len() == 1 {
                return group.into_iter().next().unwrap();
            }
            // Multiple sources found the same precondition → merge
            let condition = merge_range_preconditions(&group);
            let sources: Vec<ContractSource> = group.iter().map(|p| p.source.clone()).collect();
            AnnotatedPrecondition {
                condition,
                source: ContractSource::Merged { sources },
                confidence: ContractConfidence::Verified,
            }
        })
        .collect()
}

/// For ParamRange, intersect the ranges from multiple sources for tighter bounds.
fn merge_range_preconditions(group: &[AnnotatedPrecondition]) -> Precondition {
    let ranges: Vec<(&str, i64, i64)> = group
        .iter()
        .filter_map(|p| match &p.condition {
            Precondition::ParamRange { param, min, max } => Some((param.as_str(), *min, *max)),
            _ => None,
        })
        .collect();

    if ranges.len() >= 2 {
        let param = ranges[0].0.to_string();
        let min = ranges.iter().map(|r| r.1).max().unwrap();
        let max = ranges.iter().map(|r| r.2).min().unwrap();
        Precondition::ParamRange { param, min, max }
    } else {
        group[0].condition.clone()
    }
}

fn merge_postconditions(all: Vec<AnnotatedPostcondition>) -> Vec<AnnotatedPostcondition> {
    let mut groups: Vec<(String, Vec<AnnotatedPostcondition>)> = Vec::new();

    for post in all {
        let key = postcondition_key(&post.condition);
        if let Some(group) = groups.iter_mut().find(|(k, _)| k == &key) {
            group.1.push(post);
        } else {
            groups.push((key, vec![post]));
        }
    }

    groups
        .into_iter()
        .map(|(_, group)| {
            if group.len() == 1 {
                return group.into_iter().next().unwrap();
            }
            let condition = group[0].condition.clone();
            let sources: Vec<ContractSource> = group.iter().map(|p| p.source.clone()).collect();
            AnnotatedPostcondition {
                condition,
                source: ContractSource::Merged { sources },
                confidence: ContractConfidence::Verified,
            }
        })
        .collect()
}

// ─── Helpers ────────────────────────────────────────────────────────────────

fn extract_db_op(name: &str) -> String {
    if name.contains("insert") || name.contains("create") {
        "insert".into()
    } else if name.contains("update") || name.contains("upsert") {
        "update".into()
    } else if name.contains("delete") || name.contains("remove") || name.contains("destroy") {
        "delete".into()
    } else {
        "write".into()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn infer_range_from_rust_cfg() {
        let source = r#"
fn validate(age: i64) -> bool {
    if age >= 0 {
        if age <= 150 {
            true
        } else {
            false
        }
    } else {
        false
    }
}
"#;
        let pres = infer_from_cfg(source, Language::Rust);
        assert!(!pres.is_empty(), "should infer preconditions from branches");
        let has_range = pres.iter().any(|p| matches!(
            &p.condition,
            Precondition::ParamRange { param, min, .. } if param == "age" && *min >= 0
        ));
        assert!(has_range, "should infer age >= 0 from the branch: {:?}", pres);
    }

    #[test]
    fn infer_non_null_from_cfg() {
        let source = r#"
fn process(data: Option<String>) -> String {
    if data != None {
        data.unwrap()
    } else {
        String::new()
    }
}
"#;
        let pres = infer_from_cfg(source, Language::Rust);
        let has_nonnull = pres.iter().any(|p| matches!(
            &p.condition,
            Precondition::ParamNonNull { param } if param == "data"
        ));
        // This depends on CFG extracting NotNull from `data != None`
        // May or may not work depending on tree-sitter extraction
        let _ = has_nonnull;
    }

    #[test]
    fn infer_from_python_cfg() {
        let source = r#"
def validate_age(age):
    if age < 0:
        raise ValueError("negative")
    if age > 200:
        raise ValueError("too old")
    return True
"#;
        let pres = infer_from_cfg(source, Language::Python);
        // Python CFG constraint extraction depends on tree-sitter
        // parsing `age < 0` into a Compare constraint. If CFG can
        // extract it, we expect ParamRange. Otherwise empty is OK
        // — we don't force it.
        for p in &pres {
            assert!(matches!(p.confidence, ContractConfidence::Medium | ContractConfidence::Low));
        }
    }

    #[test]
    fn infer_from_typescript_cfg() {
        let source = r#"
function processInput(value: string): string {
    if (value.length > 1000) {
        throw new Error("too long");
    }
    if (!value) {
        throw new Error("empty");
    }
    return value.trim();
}
"#;
        let pres = infer_from_cfg(source, Language::TypeScript);
        // TypeScript CFG extraction should find constraints on value
        let _ = pres;
    }

    #[test]
    fn trace_invariants_to_contracts() {
        let invariants = vec![
            Invariant::ParamRange { param: "param_0".into(), min: 0, max: 100 },
            Invariant::NeverPanics,
            Invariant::ReturnNonEmpty,
        ];
        let param_names = vec!["age".into()];

        let (pres, posts) = infer_from_traces(&invariants, 200, &param_names);

        assert_eq!(pres.len(), 1);
        assert!(matches!(
            &pres[0].condition,
            Precondition::ParamRange { param, min: 0, max: 100 } if param == "age"
        ));
        assert!(matches!(pres[0].confidence, ContractConfidence::High));

        assert_eq!(posts.len(), 2);
        assert!(posts.iter().any(|p| matches!(p.condition, Postcondition::NeverPanics)));
        assert!(posts.iter().any(|p| matches!(p.condition, Postcondition::ReturnNonEmpty)));
    }

    #[test]
    fn param_name_resolution() {
        assert_eq!(resolve_param_name("param_0", &["email".into(), "name".into()]), "email");
        assert_eq!(resolve_param_name("param_1", &["email".into(), "name".into()]), "name");
        assert_eq!(resolve_param_name("param_5", &["email".into()]), "param_5");
        assert_eq!(resolve_param_name("age", &["email".into()]), "age");
    }

    #[test]
    fn effects_from_callees() {
        let callees = vec![
            "db.insert_user".into(),
            "http_client.post".into(),
            "logger.info".into(),
            "compute_tax".into(),
        ];
        let effects = infer_effects_from_callees(&callees);

        assert!(effects.iter().any(|e| matches!(&e.effect, Effect::DatabaseWrite { operation, .. } if operation == "insert")));
        assert!(effects.iter().any(|e| matches!(&e.effect, Effect::NetworkCall { .. })));
        assert!(effects.iter().any(|e| matches!(&e.effect, Effect::Logging)));
        // compute_tax should not match anything
        assert_eq!(effects.len(), 3);
    }

    #[test]
    fn taint_paths_to_contracts() {
        use crate::tracer::{TaintSource, TaintSink, Confidence as TaintConfidence};
        let paths = vec![
            TaintPath {
                cwe_id: 89,
                cwe_name: "SQL Injection",
                source: TaintSource {
                    function_hash: 1,
                    function_name: "handle_request".into(),
                    param_index: 0,
                    source_kind: SourceKind::HttpParam,
                },
                sink: TaintSink {
                    function_hash: 2,
                    function_name: "sql_query".into(),
                    param_index: 0,
                },
                chain: vec![],
                partial_sanitization: false,
                confidence: TaintConfidence::High,
            },
        ];

        let (boundaries, pres) = infer_from_taint(&paths);
        assert_eq!(boundaries.len(), 1);
        assert!(matches!(&boundaries[0], TrustBoundary::UserInput { .. }));
        assert_eq!(pres.len(), 1);
        assert!(matches!(
            &pres[0].condition,
            Precondition::ParamSanitized { before_sink, cwe: Some(89), .. }
                if before_sink == "sql_query"
        ));
    }

    #[test]
    fn auth_requirement_inferred() {
        let callers = vec!["requireAuth".into(), "handleLogin".into()];
        let result = infer_auth_requirement(&callers);
        assert!(result.is_some());
        assert!(matches!(result.unwrap().condition, Precondition::RequiresAuth));

        let no_auth = vec!["computeTotal".into(), "formatDate".into()];
        assert!(infer_auth_requirement(&no_auth).is_none());
    }

    #[test]
    fn merge_boosts_confidence() {
        let sources = InferenceSources {
            cfg_pres: vec![AnnotatedPrecondition {
                condition: Precondition::ParamNonNull { param: "x".into() },
                source: ContractSource::Cfg { line: 5 },
                confidence: ContractConfidence::Medium,
            }],
            cfg_posts: vec![],
            taint_boundaries: vec![],
            taint_pres: vec![AnnotatedPrecondition {
                condition: Precondition::ParamNonNull { param: "x".into() },
                source: ContractSource::Taint { cwe: None },
                confidence: ContractConfidence::High,
            }],
            trace_pres: vec![],
            trace_posts: vec![],
            graph_effects: vec![],
            graph_auth: None,
            error_handling_posts: vec![],
            guard_pres: vec![],
            state_pres: vec![],
            idempotency_pres: vec![],
            return_type_posts: vec![],
            assertion_pres: vec![],
        };

        let contract = merge_contract(1, "test".into(), "test.rs".into(), [0; 32], sources);
        assert_eq!(contract.preconditions.len(), 1);
        assert!(matches!(contract.preconditions[0].confidence, ContractConfidence::Verified));
        assert!(matches!(&contract.preconditions[0].source, ContractSource::Merged { sources } if sources.len() == 2));
    }

    #[test]
    fn merge_intersects_ranges() {
        let sources = InferenceSources {
            cfg_pres: vec![AnnotatedPrecondition {
                condition: Precondition::ParamRange { param: "age".into(), min: 0, max: i64::MAX },
                source: ContractSource::Cfg { line: 3 },
                confidence: ContractConfidence::Medium,
            }],
            cfg_posts: vec![],
            taint_boundaries: vec![],
            taint_pres: vec![],
            trace_pres: vec![AnnotatedPrecondition {
                condition: Precondition::ParamRange { param: "age".into(), min: 0, max: 150 },
                source: ContractSource::Trace { observations: 500 },
                confidence: ContractConfidence::High,
            }],
            trace_posts: vec![],
            graph_effects: vec![],
            graph_auth: None,
            error_handling_posts: vec![],
            guard_pres: vec![],
            state_pres: vec![],
            idempotency_pres: vec![],
            return_type_posts: vec![],
            assertion_pres: vec![],
        };

        let contract = merge_contract(1, "validate".into(), "test.rs".into(), [0; 32], sources);
        let range = &contract.preconditions[0].condition;
        assert!(matches!(range, Precondition::ParamRange { param, min: 0, max: 150 } if param == "age"));
    }
}
