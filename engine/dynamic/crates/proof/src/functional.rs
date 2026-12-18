//! Functional bug detection engine — pure code, no LLM.
//!
//! Detects functional correctness bugs by leveraging existing CFG, SSA,
//! constraints, interprocedural summaries, and contracts. Organized in 5 layers:
//!
//! - Layer 1: Value Flow Anomalies (SSA + CFG)
//! - Layer 2: API Contract Violations (Contracts + Call Graph)
//! - Layer 3: State & Sequence Bugs (CFG Path Analysis)
//! - Layer 4: Arithmetic & Boundary Bugs (Constant Propagation)
//! - Layer 5: Cross-Function Anomalies (Interprocedural)

use crate::cfg::{
    build_cfg, Cfg, CmpOp, Constraint, ConstraintValue, StmtKind, Terminator,
};
use crate::contract::{AnnotatedPrecondition, Precondition};
use crate::contract_infer;
use crate::ssa::{build_ssa, SsaCfg, SsaInst};
use wrkr_core::graph::Graph;
use wrkr_core::issue::{AnalysisLevel, Category, Issue, Severity};
use wrkr_core::symbol::Kind;
use wrkr_parser::Language;
use std::collections::{HashMap, HashSet};

// Issue codes
const DIM200: &str = "DIM200"; // Dead parameter (SSA-verified)
const DIM201: &str = "DIM201"; // Literal shadows in-scope variable
const DIM202: &str = "DIM202"; // Write without read (dead mutation)
const DIM203: &str = "DIM203"; // Read before write (uninitialized path)
const DIM204: &str = "DIM204"; // Constant condition (dead branch)
const DIM205: &str = "DIM205"; // Arity mismatch
#[allow(dead_code)]
const DIM206: &str = "DIM206"; // Type mismatch at call site (reserved)
const DIM207: &str = "DIM207"; // Violated precondition at call site
const DIM208: &str = "DIM208"; // Ignored error return
const DIM209: &str = "DIM209"; // State machine violation
const DIM210: &str = "DIM210"; // Double release
const DIM211: &str = "DIM211"; // Use after release
const DIM212: &str = "DIM212"; // Off-by-one
const DIM213: &str = "DIM213"; // Possible division by zero
const DIM214: &str = "DIM214"; // Inconsistent API usage (outlier)
const DIM215: &str = "DIM215"; // Contradictory null handling

/// Run all functional bug detection layers on a single function.
pub fn analyze_function(
    source: &str,
    file: &str,
    lang: Language,
    line_offset: u32,
) -> Vec<Issue> {
    let cfg = match build_cfg(source, lang) {
        Some(c) => c,
        None => return Vec::new(),
    };
    let ssa = build_ssa(&cfg, source);

    let mut issues = Vec::new();

    // Layer 1: Value Flow
    layer1_dead_params(&ssa, &cfg, source, file, line_offset, &mut issues);
    layer1_literal_shadows(&ssa, &cfg, source, file, line_offset, lang, &mut issues);
    layer1_write_without_read(&ssa, file, line_offset, &mut issues);
    layer1_read_before_write(&ssa, file, line_offset, &mut issues);
    layer1_constant_condition(&ssa, &cfg, source, file, line_offset, &mut issues);

    // Layer 2: API Contracts
    let preconditions = contract_infer::infer_from_cfg(source, lang);
    layer2_violated_precondition(&ssa, &cfg, source, &preconditions, file, line_offset, &mut issues);
    layer2_ignored_error_return(&cfg, source, file, line_offset, lang, &mut issues);

    // Layer 3: State & Sequence
    layer3_double_release(&cfg, source, file, line_offset, &mut issues);
    layer3_use_after_release(&cfg, source, file, line_offset, &mut issues);
    layer3_state_machine(&cfg, source, file, line_offset, &mut issues);

    // Layer 4: Arithmetic
    layer4_division_by_zero(&ssa, &cfg, source, file, line_offset, &mut issues);
    layer4_off_by_one(&cfg, source, file, line_offset, &mut issues);

    issues
}

/// Run cross-function analysis over an entire project's symbol graph.
pub fn analyze_cross_function(
    graph: &Graph,
    sources: &HashMap<String, String>,
) -> Vec<Issue> {
    let mut issues = Vec::new();

    // Layer 2: Arity mismatch
    layer2_arity_mismatch(graph, sources, &mut issues);

    // Layer 5: Cross-function anomalies
    layer5_inconsistent_api_usage(graph, sources, &mut issues);
    layer5_contradictory_null(graph, sources, &mut issues);

    issues
}

// ─── Layer 1: Value Flow Anomalies ──────────────────────────────────────────

/// 1a. Dead parameter — SSA-verified: a parameter whose SSA var never appears
/// in any instruction's uses, condition_uses, or original source spans.
///
/// The SSA's `Return` instruction only stores one variable (the first from the
/// span), so a param appearing later in `return x + y` would be missed. We
/// supplement SSA uses with a scan of the original source spans.
fn layer1_dead_params(
    ssa: &SsaCfg,
    cfg: &Cfg,
    source: &str,
    file: &str,
    line_offset: u32,
    issues: &mut Vec<Issue>,
) {
    let mut used_names: HashSet<String> = HashSet::new();
    for block in &ssa.blocks {
        for inst in &block.insts {
            for u in inst.uses() {
                used_names.insert(u.name.clone());
            }
        }
        for cv in &block.condition_uses {
            used_names.insert(cv.name.clone());
        }
    }

    // Supplement: scan the raw source text of all statement spans in the CFG
    // body (excluding the function signature line) for parameter identifiers.
    // This catches cases where the SSA drops uses (e.g., Return only keeps first).
    for block in &cfg.blocks {
        for stmt in &block.stmts {
            let mut spans: Vec<(usize, usize)> = Vec::new();
            match &stmt.kind {
                StmtKind::Return { value_span: Some(sp) } => spans.push(*sp),
                StmtKind::Assign { rhs_span, .. } => spans.push(*rhs_span),
                StmtKind::Call { arg_spans, .. } => {
                    for sp in arg_spans { spans.push(*sp); }
                }
                StmtKind::Expr { span } => spans.push(*span),
                StmtKind::Declare { init_span: Some(sp), .. } => spans.push(*sp),
                _ => continue,
            };
            for span in &spans {
                let text = safe_slice(source, *span);
                for param in &ssa.params {
                    if text_contains_ident(text, &param.name) {
                        used_names.insert(param.name.clone());
                    }
                }
            }
        }
    }

    for param in &ssa.params {
        if param.name.starts_with('_')
            || param.name == "self"
            || param.name == "cls"
            || param.name == "this"
        {
            continue;
        }

        if !used_names.contains(&param.name) {
            issues.push(Issue {
                file: file.to_string(),
                line: line_offset,
                col: 0,
                end_line: line_offset,
                end_col: 0,
                severity: Severity::Warning,
                code: DIM200,
                message: format!(
                    "Parameter '{}' in '{}' is never used (SSA-verified)",
                    param.name, ssa.function_name
                ),
                category: Category::FunctionalBug,
                level: AnalysisLevel::DataFlow,
                fix: None,
            });
        }
    }
}

/// 1b. Literal shadows variable — detects when a call site passes a hardcoded
/// literal in a position where an in-scope variable of the same name exists.
/// e.g. `fetchData({ offset: 50 })` when `offset` is a local variable.
fn layer1_literal_shadows(
    ssa: &SsaCfg,
    cfg: &Cfg,
    source: &str,
    file: &str,
    line_offset: u32,
    _lang: Language,
    issues: &mut Vec<Issue>,
) {
    let in_scope_vars: HashSet<&str> = ssa
        .params
        .iter()
        .map(|p| p.name.as_str())
        .chain(
            ssa.blocks
                .iter()
                .flat_map(|b| b.insts.iter())
                .filter_map(|inst| inst.def())
                .map(|d| d.name.as_str()),
        )
        .collect();

    for block in &cfg.blocks {
        for stmt in &block.stmts {
            if let StmtKind::Call { arg_spans, callee_span, .. } = &stmt.kind {
                let callee = safe_slice(source, *callee_span);
                for span in arg_spans {
                    let arg_text = safe_slice(source, *span).trim();
                    check_object_literal_shadows(
                        arg_text,
                        &in_scope_vars,
                        callee,
                        file,
                        line_offset + byte_to_line(source, span.0),
                        issues,
                    );
                }
            }
        }
    }
}

fn check_object_literal_shadows(
    text: &str,
    in_scope: &HashSet<&str>,
    callee: &str,
    file: &str,
    line: u32,
    issues: &mut Vec<Issue>,
) {
    let trimmed = text.trim();
    if !trimmed.starts_with('{') || !trimmed.ends_with('}') {
        return;
    }
    let inner = &trimmed[1..trimmed.len() - 1];

    for pair in inner.split(',') {
        let pair = pair.trim();
        if let Some(colon_pos) = pair.find(':') {
            let key = pair[..colon_pos].trim();
            let value = pair[colon_pos + 1..].trim();

            if in_scope.contains(key) && is_literal_value(value) {
                issues.push(Issue {
                    file: file.to_string(),
                    line,
                    col: 0,
                    end_line: line,
                    end_col: 0,
                    severity: Severity::Warning,
                    code: DIM201,
                    message: format!(
                        "Call to '{}' passes literal {} for '{}', but '{}' is a variable in scope — did you mean to use the variable?",
                        callee, value, key, key
                    ),
                    category: Category::FunctionalBug,
                    level: AnalysisLevel::DataFlow,
                    fix: None,
                });
            }
        }
    }
}

/// 1c. Write without read — a variable is assigned but its value never flows to
/// a return, call, or side-effect.
fn layer1_write_without_read(
    ssa: &SsaCfg,
    file: &str,
    line_offset: u32,
    issues: &mut Vec<Issue>,
) {
    let all_used: HashSet<(String, u32)> = ssa
        .blocks
        .iter()
        .flat_map(|b| b.insts.iter())
        .flat_map(|inst| inst.uses().into_iter())
        .map(|v| (v.name.clone(), v.version))
        .collect();

    for block in &ssa.blocks {
        for inst in &block.insts {
            let target = match inst {
                SsaInst::Assign { target, .. } => Some(target),
                SsaInst::Declare {
                    target, init_uses, ..
                } if !init_uses.is_empty() => Some(target),
                _ => None,
            };

            if let Some(target) = target {
                if target.name.starts_with('_') {
                    continue;
                }
                if ssa.params.iter().any(|p| p.name == target.name) {
                    continue;
                }

                if !all_used.contains(&(target.name.clone(), target.version)) {
                    let is_last_version = !ssa
                        .blocks
                        .iter()
                        .flat_map(|b| b.insts.iter())
                        .any(|other| {
                            other
                                .def()
                                .map_or(false, |d| d.name == target.name && d.version > target.version)
                        });

                    if is_last_version {
                        issues.push(Issue {
                            file: file.to_string(),
                            line: line_offset,
                            col: 0,
                            end_line: line_offset,
                            end_col: 0,
                            severity: Severity::Warning,
                            code: DIM202,
                            message: format!(
                                "Variable '{}' is assigned but never read — dead mutation",
                                target.name
                            ),
                            category: Category::FunctionalBug,
                            level: AnalysisLevel::DataFlow,
                            fix: None,
                        });
                    }
                }
            }
        }
    }
}

/// 1d. Read before write — use of version 0 (uninitialized) of a non-parameter variable.
fn layer1_read_before_write(
    ssa: &SsaCfg,
    file: &str,
    line_offset: u32,
    issues: &mut Vec<Issue>,
) {
    let param_names: HashSet<&str> = ssa.params.iter().map(|p| p.name.as_str()).collect();
    let mut reported: HashSet<String> = HashSet::new();

    for block in &ssa.blocks {
        for inst in &block.insts {
            for u in inst.uses() {
                if u.version == 0 && !param_names.contains(u.name.as_str()) && reported.insert(u.name.clone()) {
                    issues.push(Issue {
                        file: file.to_string(),
                        line: line_offset,
                        col: 0,
                        end_line: line_offset,
                        end_col: 0,
                        severity: Severity::Warning,
                        code: DIM203,
                        message: format!(
                            "Variable '{}' may be used before initialization on some path",
                            u.name
                        ),
                        category: Category::FunctionalBug,
                        level: AnalysisLevel::DataFlow,
                        fix: None,
                    });
                }
            }
        }
    }
}

/// 1e. Constant condition — branch condition always evaluates to the same value.
fn layer1_constant_condition(
    ssa: &SsaCfg,
    cfg: &Cfg,
    source: &str,
    file: &str,
    line_offset: u32,
    issues: &mut Vec<Issue>,
) {
    let literal_defs = collect_literal_defs(ssa, cfg, source);

    for block in &cfg.blocks {
        if let Terminator::Branch { condition, .. } = &block.terminator {
            if let Some(ref constraint) = condition.constraint {
                if let Some(always_val) = evaluate_constant_constraint(constraint, &literal_defs) {
                    let cond_line = line_offset + byte_to_line(source, condition.span.0);
                    let branch_str = if always_val { "always true" } else { "always false" };
                    issues.push(Issue {
                        file: file.to_string(),
                        line: cond_line,
                        col: 0,
                        end_line: cond_line,
                        end_col: 0,
                        severity: Severity::Warning,
                        code: DIM204,
                        message: format!(
                            "Condition is {} — branch is dead code",
                            branch_str
                        ),
                        category: Category::FunctionalBug,
                        level: AnalysisLevel::DataFlow,
                        fix: None,
                    });
                }
            }
        }
    }
}

fn collect_literal_defs(ssa: &SsaCfg, _cfg: &Cfg, source: &str) -> HashMap<String, ConstraintValue> {
    let mut literals = HashMap::new();

    for block in &ssa.blocks {
        for inst in &block.insts {
            match inst {
                SsaInst::Assign { target, original_span, uses, .. } if uses.is_empty() => {
                    let rhs = safe_slice(source, *original_span).trim();
                    if let Some(val) = parse_literal(rhs) {
                        literals.insert(target.name.clone(), val);
                    }
                }
                SsaInst::Declare { target, original_span, init_uses, .. } if init_uses.is_empty() => {
                    let rhs = safe_slice(source, *original_span).trim();
                    if let Some(val) = parse_literal(rhs) {
                        literals.insert(target.name.clone(), val);
                    }
                }
                _ => {}
            }
        }
    }
    literals
}

fn evaluate_constant_constraint(
    constraint: &Constraint,
    literals: &HashMap<String, ConstraintValue>,
) -> Option<bool> {
    match constraint {
        Constraint::Compare { var, op, value } => {
            let var_name = var.base_name();
            let var_val = literals.get(var_name)?;
            evaluate_compare(var_val, *op, value)
        }
        Constraint::NotNull(var) => {
            let var_val = literals.get(var.base_name())?;
            Some(!matches!(var_val, ConstraintValue::Null))
        }
        Constraint::IsNull(var) => {
            let name = var.base_name();
            if name == "_" { return None; }
            let var_val = literals.get(name)?;
            Some(matches!(var_val, ConstraintValue::Null))
        }
        Constraint::And(a, b) => {
            let va = evaluate_constant_constraint(a, literals)?;
            let vb = evaluate_constant_constraint(b, literals)?;
            Some(va && vb)
        }
        Constraint::Or(a, b) => {
            let va = evaluate_constant_constraint(a, literals)?;
            let vb = evaluate_constant_constraint(b, literals)?;
            Some(va || vb)
        }
        Constraint::Not(inner) => {
            let v = evaluate_constant_constraint(inner, literals)?;
            Some(!v)
        }
        _ => None,
    }
}

fn evaluate_compare(left: &ConstraintValue, op: CmpOp, right: &ConstraintValue) -> Option<bool> {
    match (left, right) {
        (ConstraintValue::Int(a), ConstraintValue::Int(b)) => Some(cmp_op(*a, op, *b)),
        (ConstraintValue::Float(a), ConstraintValue::Float(b)) => Some(cmp_op_f64(*a, op, *b)),
        (ConstraintValue::Bool(a), ConstraintValue::Bool(b)) => match op {
            CmpOp::Eq => Some(a == b),
            CmpOp::Ne => Some(a != b),
            _ => None,
        },
        (ConstraintValue::Str(a), ConstraintValue::Str(b)) => match op {
            CmpOp::Eq => Some(a == b),
            CmpOp::Ne => Some(a != b),
            _ => None,
        },
        (ConstraintValue::Null, ConstraintValue::Null) => match op {
            CmpOp::Eq => Some(true),
            CmpOp::Ne => Some(false),
            _ => None,
        },
        _ => None,
    }
}

fn cmp_op(a: i64, op: CmpOp, b: i64) -> bool {
    match op {
        CmpOp::Eq => a == b,
        CmpOp::Ne => a != b,
        CmpOp::Lt => a < b,
        CmpOp::Le => a <= b,
        CmpOp::Gt => a > b,
        CmpOp::Ge => a >= b,
    }
}

fn cmp_op_f64(a: f64, op: CmpOp, b: f64) -> bool {
    match op {
        CmpOp::Eq => (a - b).abs() < f64::EPSILON,
        CmpOp::Ne => (a - b).abs() >= f64::EPSILON,
        CmpOp::Lt => a < b,
        CmpOp::Le => a <= b,
        CmpOp::Gt => a > b,
        CmpOp::Ge => a >= b,
    }
}

// ─── Layer 2: API Contract Violations ───────────────────────────────────────

/// 2a. Arity mismatch — call site passes wrong number of arguments.
fn layer2_arity_mismatch(
    graph: &Graph,
    sources: &HashMap<String, String>,
    issues: &mut Vec<Issue>,
) {
    let mut fn_params: HashMap<String, (String, u32, usize)> = HashMap::new();
    for sym in graph.all_symbols() {
        if !matches!(sym.kind, Kind::Function | Kind::Method) {
            continue;
        }
        let source = sym.source();
        if source.is_empty() { continue; }
        let file = graph.file_path(sym.file_id).unwrap_or_default();
        let lang = match Language::from_path(std::path::Path::new(&file)) {
            Some(l) => l,
            None => continue,
        };
        if let Some(cfg) = build_cfg(&source, lang) {
            fn_params.insert(sym.name.clone(), (file, sym.start, cfg.params.len()));
        }
    }

    for (file, source) in sources {
        let lang = match Language::from_path(std::path::Path::new(file)) {
            Some(l) => l,
            None => continue,
        };
        let cfg = match build_cfg(source, lang) {
            Some(c) => c,
            None => continue,
        };

        for block in &cfg.blocks {
            for stmt in &block.stmts {
                if let StmtKind::Call { callee_span, arg_spans, .. } = &stmt.kind {
                    let callee = safe_slice(source, *callee_span);
                    let callee_name = callee.rsplit('.').next().unwrap_or(callee);

                    if let Some((_, _, expected_params)) = fn_params.get(callee_name) {
                        let actual = arg_spans.len();
                        if actual != *expected_params && *expected_params > 0 {
                            let line = byte_to_line(source, callee_span.0);
                            issues.push(Issue {
                                file: file.to_string(),
                                line: line + 1,
                                col: 0,
                                end_line: line + 1,
                                end_col: 0,
                                severity: Severity::Warning,
                                code: DIM205,
                                message: format!(
                                    "'{}' expects {} argument(s) but called with {}",
                                    callee_name, expected_params, actual
                                ),
                                category: Category::FunctionalBug,
                                level: AnalysisLevel::CrossFunction,
                                fix: None,
                            });
                        }
                    }
                }
            }
        }
    }
}

/// 2c. Violated precondition at call site — a literal argument violates an inferred precondition.
fn layer2_violated_precondition(
    _ssa: &SsaCfg,
    _cfg: &Cfg,
    source: &str,
    preconditions: &[AnnotatedPrecondition],
    file: &str,
    line_offset: u32,
    issues: &mut Vec<Issue>,
) {
    // Delegate to contract_verify which does proper call-site analysis
    // with AST-level argument inspection instead of string matching
    let violations = crate::contract_verify::check_caller_preconditions(
        source,
        "",
        preconditions,
    );

    for v in violations {
        let line = line_offset + v.line;
        issues.push(Issue {
            file: file.to_string(),
            line,
            col: 0,
            end_line: line,
            end_col: 0,
            severity: Severity::Error,
            code: DIM207,
            message: v.description,
            category: Category::FunctionalBug,
            level: AnalysisLevel::DataFlow,
            fix: None,
        });
    }
}

/// 2d. Ignored error return — call to a function that can fail but return value discarded.
fn layer2_ignored_error_return(
    cfg: &Cfg,
    source: &str,
    file: &str,
    line_offset: u32,
    _lang: Language,
    issues: &mut Vec<Issue>,
) {
    static ERROR_PATTERNS: &[&str] = &[
        "fetch", "open", "read", "write", "connect", "send", "recv",
        "execute", "query", "parse", "decode", "encode",
        "create", "delete", "update", "save", "load",
    ];

    for block in &cfg.blocks {
        for stmt in &block.stmts {
            if let StmtKind::Call { callee_span, .. } = &stmt.kind {
                let callee = safe_slice(source, *callee_span);
                let callee_lower = callee.to_lowercase();

                let might_fail = ERROR_PATTERNS.iter().any(|p| callee_lower.contains(p));
                if !might_fail { continue; }

                let at_stmt_level = matches!(stmt.kind, StmtKind::Call { .. });
                if !at_stmt_level { continue; }

                let is_assigned = block.stmts.iter().any(|s| match &s.kind {
                    StmtKind::Assign { rhs_span, .. } | StmtKind::Declare { init_span: Some(rhs_span), .. } => {
                        rhs_span.0 <= callee_span.0 && rhs_span.1 >= callee_span.1
                    }
                    _ => false,
                });

                if !is_assigned {
                    let has_await_or_try = {
                        let ctx_start = if callee_span.0 > 20 { callee_span.0 - 20 } else { 0 };
                        let ctx = safe_slice(source, (ctx_start, callee_span.0));
                        ctx.contains("await") || ctx.contains("try") || ctx.contains("?")
                    };

                    if has_await_or_try { continue; }

                    let line = line_offset + byte_to_line(source, callee_span.0);
                    issues.push(Issue {
                        file: file.to_string(),
                        line,
                        col: 0,
                        end_line: line,
                        end_col: 0,
                        severity: Severity::Warning,
                        code: DIM208,
                        message: format!(
                            "Return value of '{}' is ignored — this function may fail",
                            callee
                        ),
                        category: Category::FunctionalBug,
                        level: AnalysisLevel::DataFlow,
                        fix: None,
                    });
                }
            }
        }
    }
}

// ─── Layer 3: State & Sequence Bugs ─────────────────────────────────────────

static RESOURCE_ACQUIRE: &[(&str, &str)] = &[
    ("open", "close"),
    ("connect", "disconnect"),
    ("lock", "unlock"),
    ("acquire", "release"),
    ("begin", "commit"),
    ("subscribe", "unsubscribe"),
    ("fopen", "fclose"),
    ("createConnection", "destroyConnection"),
];

/// 3a. State machine violation — calling an operation without required predecessor.
fn layer3_state_machine(
    cfg: &Cfg,
    source: &str,
    file: &str,
    line_offset: u32,
    issues: &mut Vec<Issue>,
) {
    static REQUIRED_SEQUENCES: &[(&str, &str)] = &[
        ("connect", "send"),
        ("connect", "write"),
        ("connect", "recv"),
        ("connect", "read"),
        ("open", "read"),
        ("open", "write"),
        ("begin", "commit"),
        ("begin", "rollback"),
        ("lock", "unlock"),
        ("subscribe", "publish"),
        ("init", "start"),
        ("login", "fetchData"),
        ("authenticate", "authorize"),
    ];

    // Use dominator tree: for each dependent call, check if a prerequisite
    // call's block is an ancestor in the dominator tree.
    let idom = cfg.dominators(); // immediate dominator map: block -> idom(block)

    // Collect (call_name_suffix, block_id, byte_offset) for each call in CFG
    let mut call_locations: Vec<(String, usize, usize)> = Vec::new();
    for (bid, block) in cfg.blocks.iter().enumerate() {
        for stmt in &block.stmts {
            if let StmtKind::Call { callee_span, .. } = &stmt.kind {
                let callee = safe_slice(source, *callee_span);
                let suffix = callee.rsplit('.').next().unwrap_or(callee);
                call_locations.push((suffix.to_string(), bid, callee_span.0));
            }
        }
    }

    // Build full dominator set for a block by walking up the idom chain
    let dominates = |ancestor: usize, mut block: usize| -> bool {
        let mut steps = 0;
        while steps < cfg.blocks.len() {
            if block == ancestor { return true; }
            match idom.get(&block) {
                Some(&parent) if parent != block => block = parent,
                _ => return false,
            }
            steps += 1;
        }
        false
    };

    for &(prerequisite, dependent) in REQUIRED_SEQUENCES {
        let prereq_blocks: Vec<usize> = call_locations.iter()
            .filter(|(name, _, _)| name == prerequisite)
            .map(|(_, bid, _)| *bid)
            .collect();

        for (name, dep_bid, byte_offset) in &call_locations {
            if name != dependent { continue; }

            if prereq_blocks.is_empty() {
                // No prerequisite call exists in the function at all
                let line = line_offset + byte_to_line(source, *byte_offset);
                issues.push(Issue {
                    file: file.to_string(),
                    line,
                    col: 0,
                    end_line: line,
                    end_col: 0,
                    severity: Severity::Warning,
                    code: DIM209,
                    message: format!(
                        "'{}' called without any preceding '{}' in function",
                        dependent, prerequisite
                    ),
                    category: Category::FunctionalBug,
                    level: AnalysisLevel::DataFlow,
                    fix: None,
                });
            } else {
                // Check if any prerequisite block dominates the dependent block
                let has_dominating_prereq = prereq_blocks.iter().any(|&pbid| dominates(pbid, *dep_bid));
                if !has_dominating_prereq {
                    let line = line_offset + byte_to_line(source, *byte_offset);
                    issues.push(Issue {
                        file: file.to_string(),
                        line,
                        col: 0,
                        end_line: line,
                        end_col: 0,
                        severity: Severity::Warning,
                        code: DIM209,
                        message: format!(
                            "'{}' called without '{}' dominating it — reachable without prerequisite",
                            dependent, prerequisite
                        ),
                        category: Category::FunctionalBug,
                        level: AnalysisLevel::DataFlow,
                        fix: None,
                    });
                }
            }
        }
    }
}

/// 3b. Double release — a resource is released twice on a CFG path
/// without intervening acquire. Uses reverse postorder to analyze paths.
fn layer3_double_release(
    cfg: &Cfg,
    source: &str,
    file: &str,
    line_offset: u32,
    issues: &mut Vec<Issue>,
) {
    let rpo = cfg.reverse_postorder();

    for &(acquire, release) in RESOURCE_ACQUIRE {
        // Track: for each block, has a release happened without a subsequent acquire?
        let mut block_released: HashMap<usize, bool> = HashMap::new();

        for &bid in &rpo {
            let block = &cfg.blocks[bid];
            let preds = cfg.predecessors.get(&bid).cloned().unwrap_or_default();
            let mut released = false;
            for pred in &preds {
                if block_released.get(pred).copied().unwrap_or(false) {
                    released = true;
                    break;
                }
            }

            for stmt in &block.stmts {
                if let StmtKind::Call { callee_span, .. } = &stmt.kind {
                    let callee = safe_slice(source, *callee_span);
                    let suffix = callee.rsplit('.').next().unwrap_or(callee);

                    if suffix == acquire {
                        released = false;
                    } else if suffix == release {
                        if released {
                            let line = line_offset + byte_to_line(source, callee_span.0);
                            issues.push(Issue {
                                file: file.to_string(),
                                line,
                                col: 0,
                                end_line: line,
                                end_col: 0,
                                severity: Severity::Error,
                                code: DIM210,
                                message: format!(
                                    "Double '{}' without intervening '{}'",
                                    release, acquire
                                ),
                                category: Category::FunctionalBug,
                                level: AnalysisLevel::DataFlow,
                                fix: None,
                            });
                        }
                        released = true;
                    }
                }
            }
            block_released.insert(bid, released);
        }
    }
}

/// 3c. Use after release — resource operation after release on a CFG path.
fn layer3_use_after_release(
    cfg: &Cfg,
    source: &str,
    file: &str,
    line_offset: u32,
    issues: &mut Vec<Issue>,
) {
    let rpo = cfg.reverse_postorder();

    for &(acquire, release) in RESOURCE_ACQUIRE {
        let use_patterns: &[&str] = match acquire {
            "open" => &["read", "write", "seek", "flush"],
            "connect" => &["send", "recv", "write", "read", "query", "execute"],
            "lock" => &["read", "write", "get", "set"],
            "begin" => &["execute", "query", "insert", "update", "delete"],
            _ => continue,
        };

        let mut block_released: HashMap<usize, bool> = HashMap::new();

        for &bid in &rpo {
            let block = &cfg.blocks[bid];
            let preds = cfg.predecessors.get(&bid).cloned().unwrap_or_default();
            let mut released = false;
            for pred in &preds {
                if block_released.get(pred).copied().unwrap_or(false) {
                    released = true;
                    break;
                }
            }

            for stmt in &block.stmts {
                if let StmtKind::Call { callee_span, .. } = &stmt.kind {
                    let callee = safe_slice(source, *callee_span);
                    let suffix = callee.rsplit('.').next().unwrap_or(callee);

                    if suffix == acquire {
                        released = false;
                    } else if suffix == release {
                        released = true;
                    } else if released && use_patterns.contains(&suffix) {
                        let line = line_offset + byte_to_line(source, callee_span.0);
                        issues.push(Issue {
                            file: file.to_string(),
                            line,
                            col: 0,
                            end_line: line,
                            end_col: 0,
                            severity: Severity::Error,
                            code: DIM211,
                            message: format!(
                                "'{}' called after '{}' — use after release",
                                suffix, release
                            ),
                            category: Category::FunctionalBug,
                            level: AnalysisLevel::DataFlow,
                            fix: None,
                        });
                    }
                }
            }
            block_released.insert(bid, released);
        }
    }
}

// ─── Layer 4: Arithmetic & Boundary Bugs ────────────────────────────────────

/// 4a. Off-by-one — loop bound patterns that likely access out of range.
fn layer4_off_by_one(
    cfg: &Cfg,
    source: &str,
    file: &str,
    line_offset: u32,
    issues: &mut Vec<Issue>,
) {
    for block in &cfg.blocks {
        if let Terminator::Branch { condition, then_block, .. } = &block.terminator {
            let is_loop_back = cfg.successors.get(then_block)
                .map_or(false, |succs| succs.contains(&block.id));

            if !is_loop_back { continue; }

            if let Some(ref constraint) = condition.constraint {
                check_off_by_one(constraint, cfg, source, file, line_offset, condition.span, then_block, issues);
            }
        }
    }
}

fn check_off_by_one(
    constraint: &Constraint,
    cfg: &Cfg,
    source: &str,
    file: &str,
    line_offset: u32,
    cond_span: (usize, usize),
    body_block: &usize,
    issues: &mut Vec<Issue>,
) {
    if let Constraint::Compare { var, op, value } = constraint {
        let var_name = var.base_name();

        let accesses_plus_one = if let Some(body) = cfg.blocks.get(*body_block) {
            body.stmts.iter().any(|s| {
                let text = safe_slice(source, s.span);
                text.contains(&format!("{}+1]", var_name))
                    || text.contains(&format!("{} + 1]", var_name))
                    || text.contains(&format!("{}+ 1]", var_name))
                    || text.contains(&format!("{} +1]", var_name))
            })
        } else {
            false
        };

        let uses_le_with_length = matches!(op, CmpOp::Le) && {
            match value {
                ConstraintValue::Var(v) => {
                    let vn = v.canonical();
                    vn.ends_with(".length") || vn.ends_with(".len()") || vn.ends_with(".size()")
                        || vn.ends_with(".count") || vn.ends_with(".Length")
                }
                _ => false,
            }
        };

        if uses_le_with_length || (matches!(op, CmpOp::Lt) && accesses_plus_one) {
            let line = line_offset + byte_to_line(source, cond_span.0);
            let reason = if uses_le_with_length {
                format!("Loop uses '<=' with array length for '{}' — likely off-by-one (should be '<')", var_name)
            } else {
                format!("Loop accesses '{}+1' inside body but iterates with '<' — possible off-by-one", var_name)
            };

            issues.push(Issue {
                file: file.to_string(),
                line,
                col: 0,
                end_line: line,
                end_col: 0,
                severity: Severity::Warning,
                code: DIM212,
                message: reason,
                category: Category::FunctionalBug,
                level: AnalysisLevel::DataFlow,
                fix: None,
            });
        }
    }
}

/// 4c. Division by zero — divisor's reaching definition can be zero.
fn layer4_division_by_zero(
    ssa: &SsaCfg,
    cfg: &Cfg,
    source: &str,
    file: &str,
    line_offset: u32,
    issues: &mut Vec<Issue>,
) {
    let literal_defs = collect_literal_defs(ssa, cfg, source);

    for block in &cfg.blocks {
        for stmt in &block.stmts {
            let span = match &stmt.kind {
                StmtKind::Assign { rhs_span, .. } => *rhs_span,
                StmtKind::Declare { init_span: Some(sp), .. } => *sp,
                StmtKind::Expr { span } => *span,
                _ => continue,
            };

            let text = safe_slice(source, span);
            check_div_by_zero(text, &literal_defs, file, line_offset + byte_to_line(source, span.0), issues);
        }
    }
}

fn check_div_by_zero(
    text: &str,
    literals: &HashMap<String, ConstraintValue>,
    file: &str,
    line: u32,
    issues: &mut Vec<Issue>,
) {
    let dividers = [" / ", " % "];
    for div in &dividers {
        if let Some(pos) = text.find(div) {
            let divisor = text[pos + div.len()..].trim();
            let divisor_token = divisor.split(|c: char| !c.is_alphanumeric() && c != '_').next().unwrap_or("");

            let is_zero = if divisor_token == "0" {
                true
            } else if let Some(ConstraintValue::Int(0)) = literals.get(divisor_token) {
                true
            } else if let Some(ConstraintValue::Float(f)) = literals.get(divisor_token) {
                *f == 0.0
            } else {
                false
            };

            if is_zero {
                issues.push(Issue {
                    file: file.to_string(),
                    line,
                    col: 0,
                    end_line: line,
                    end_col: 0,
                    severity: Severity::Error,
                    code: DIM213,
                    message: format!(
                        "Division by zero: divisor '{}' is zero or evaluates to zero",
                        divisor_token
                    ),
                    category: Category::FunctionalBug,
                    level: AnalysisLevel::DataFlow,
                    fix: None,
                });
            }
        }
    }
}

// ─── Layer 5: Cross-Function Anomalies ──────────────────────────────────────

/// 5a. Inconsistent API usage — majority-vote outlier detection across call sites.
fn layer5_inconsistent_api_usage(
    _graph: &Graph,
    sources: &HashMap<String, String>,
    issues: &mut Vec<Issue>,
) {
    struct CallSiteInfo {
        file: String,
        line: u32,
        arg_pattern: ArgPattern,
    }

    let mut call_sites: HashMap<String, Vec<CallSiteInfo>> = HashMap::new();

    for (file, source) in sources {
        let lang = match Language::from_path(std::path::Path::new(file)) {
            Some(l) => l,
            None => continue,
        };
        let cfg = match build_cfg(source, lang) {
            Some(c) => c,
            None => continue,
        };

        for block in &cfg.blocks {
            for stmt in &block.stmts {
                if let StmtKind::Call { callee_span, arg_spans, .. } = &stmt.kind {
                    let callee = safe_slice(source, *callee_span);
                    let callee_key = callee.rsplit('.').next().unwrap_or(callee).to_string();

                    if callee_key.len() < 2 || arg_spans.is_empty() { continue; }

                    let pattern = classify_args(source, arg_spans);
                    let line = byte_to_line(source, callee_span.0) + 1;

                    call_sites.entry(callee_key).or_default().push(CallSiteInfo {
                        file: file.clone(),
                        line,
                        arg_pattern: pattern,
                    });
                }
            }
        }
    }

    for (fn_name, sites) in &call_sites {
        if sites.len() < 3 { continue; }

        let mut pattern_counts: HashMap<&ArgPattern, usize> = HashMap::new();
        for site in sites {
            *pattern_counts.entry(&site.arg_pattern).or_insert(0) += 1;
        }

        let total = sites.len();
        let majority_threshold = (total as f64 * 0.75) as usize;

        for (pattern, count) in &pattern_counts {
            if *count >= majority_threshold {
                for site in sites {
                    if &site.arg_pattern != *pattern {
                        let majority_desc = match pattern {
                            ArgPattern::Variable => "variables",
                            ArgPattern::Literal(_) => "literals",
                            ArgPattern::Mixed => "mixed",
                        };
                        let outlier_desc = match &site.arg_pattern {
                            ArgPattern::Variable => "variable".to_string(),
                            ArgPattern::Literal(v) => format!("literal {}", v),
                            ArgPattern::Mixed => "mixed".to_string(),
                        };

                        issues.push(Issue {
                            file: site.file.clone(),
                            line: site.line,
                            col: 0,
                            end_line: site.line,
                            end_col: 0,
                            severity: Severity::Warning,
                            code: DIM214,
                            message: format!(
                                "Inconsistent call to '{}': {} of {} call sites use {}, but this one uses {} — likely bug",
                                fn_name, count, total, majority_desc, outlier_desc
                            ),
                            category: Category::FunctionalBug,
                            level: AnalysisLevel::CrossFunction,
                            fix: None,
                        });
                    }
                }
            }
        }
    }
}

fn classify_args(source: &str, arg_spans: &[(usize, usize)]) -> ArgPattern {
    let mut all_literal = true;
    let mut all_variable = true;
    let mut first_literal = None;

    for span in arg_spans {
        let text = safe_slice(source, *span).trim();
        if is_literal_value(text) {
            all_variable = false;
            if first_literal.is_none() {
                first_literal = Some(text.to_string());
            }
        } else {
            all_literal = false;
        }
    }

    if all_literal {
        ArgPattern::Literal(first_literal.unwrap_or_default())
    } else if all_variable {
        ArgPattern::Variable
    } else {
        ArgPattern::Mixed
    }
}

/// 5c. Contradictory null handling — calling with potentially-null arg
/// where callee requires non-null.
fn layer5_contradictory_null(
    graph: &Graph,
    sources: &HashMap<String, String>,
    issues: &mut Vec<Issue>,
) {
    let mut non_null_params: HashMap<String, HashSet<String>> = HashMap::new();

    for sym in graph.all_symbols() {
        if !matches!(sym.kind, Kind::Function | Kind::Method) { continue; }
        let source = sym.source();
        if source.is_empty() { continue; }
        let file = graph.file_path(sym.file_id).unwrap_or_default();
        let lang = match Language::from_path(std::path::Path::new(&file)) {
            Some(l) => l,
            None => continue,
        };

        let preconditions = contract_infer::infer_from_cfg(&source, lang);
        for pre in &preconditions {
            if let Precondition::ParamNonNull { param: name } = &pre.condition {
                non_null_params.entry(sym.name.clone()).or_default().insert(name.clone());
            }
        }
    }

    if non_null_params.is_empty() { return; }

    for (file, source) in sources {
        let lang = match Language::from_path(std::path::Path::new(file)) {
            Some(l) => l,
            None => continue,
        };
        let cfg = match build_cfg(source, lang) {
            Some(c) => c,
            None => continue,
        };

        for block in &cfg.blocks {
            for stmt in &block.stmts {
                if let StmtKind::Call { callee_span, arg_spans, .. } = &stmt.kind {
                    let callee = safe_slice(source, *callee_span);
                    let callee_name = callee.rsplit('.').next().unwrap_or(callee);

                    if let Some(_required_non_null) = non_null_params.get(callee_name) {
                        for span in arg_spans {
                            let arg_text = safe_slice(source, *span).trim();
                            if is_null_literal(arg_text) {
                                let line = byte_to_line(source, span.0) + 1;
                                issues.push(Issue {
                                    file: file.to_string(),
                                    line,
                                    col: 0,
                                    end_line: line,
                                    end_col: 0,
                                    severity: Severity::Error,
                                    code: DIM215,
                                    message: format!(
                                        "Null passed to '{}' which requires non-null parameter",
                                        callee_name
                                    ),
                                    category: Category::FunctionalBug,
                                    level: AnalysisLevel::CrossFunction,
                                    fix: None,
                                });
                            }
                        }
                    }
                }
            }
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Hash)]
enum ArgPattern {
    Variable,
    Literal(String),
    Mixed,
}

// ─── Helpers ────────────────────────────────────────────────────────────────

/// Check if `text` contains `ident` as a standalone identifier (not a substring
/// of a longer word). e.g., `text_contains_ident("x + y", "y")` is true, but
/// `text_contains_ident("xylophone", "y")` is false.
fn text_contains_ident(text: &str, ident: &str) -> bool {
    let bytes = text.as_bytes();
    let ident_bytes = ident.as_bytes();
    let ilen = ident_bytes.len();
    if ilen == 0 || ilen > bytes.len() {
        return false;
    }

    for i in 0..=(bytes.len() - ilen) {
        if &bytes[i..i + ilen] != ident_bytes {
            continue;
        }
        let before_ok = i == 0 || !is_ident_char(bytes[i - 1]);
        let after_ok = (i + ilen) == bytes.len() || !is_ident_char(bytes[i + ilen]);
        if before_ok && after_ok {
            return true;
        }
    }
    false
}

fn is_ident_char(b: u8) -> bool {
    b.is_ascii_alphanumeric() || b == b'_'
}

fn safe_slice(source: &str, span: (usize, usize)) -> &str {
    if span.0 < span.1 && span.1 <= source.len() {
        &source[span.0..span.1]
    } else {
        ""
    }
}

fn byte_to_line(source: &str, byte_offset: usize) -> u32 {
    source[..byte_offset.min(source.len())]
        .chars()
        .filter(|&c| c == '\n')
        .count() as u32
}

fn is_literal_value(s: &str) -> bool {
    let s = s.trim();
    if s.is_empty() { return false; }
    if s.parse::<f64>().is_ok() { return true; }
    if (s.starts_with('"') && s.ends_with('"'))
        || (s.starts_with('\'') && s.ends_with('\''))
        || (s.starts_with('`') && s.ends_with('`'))
    {
        return true;
    }
    matches!(s, "true" | "false" | "null" | "None" | "nil" | "undefined" | "NaN" | "Infinity")
}

fn is_null_literal(s: &str) -> bool {
    matches!(s.trim(), "null" | "None" | "nil" | "undefined" | "NULL" | "nullptr")
}

fn is_empty_literal(s: &str) -> bool {
    let t = s.trim();
    matches!(t, "\"\"" | "''" | "``" | "[]" | "{}" | "String::new()" | "vec![]" | "Vec::new()")
}

fn parse_literal(s: &str) -> Option<ConstraintValue> {
    let t = s.trim();
    if let Ok(v) = t.parse::<i64>() {
        return Some(ConstraintValue::Int(v));
    }
    if let Ok(v) = t.parse::<f64>() {
        return Some(ConstraintValue::Float(v));
    }
    match t {
        "true" => return Some(ConstraintValue::Bool(true)),
        "false" => return Some(ConstraintValue::Bool(false)),
        "null" | "None" | "nil" | "undefined" | "NULL" | "nullptr" => {
            return Some(ConstraintValue::Null);
        }
        _ => {}
    }
    if (t.starts_with('"') && t.ends_with('"'))
        || (t.starts_with('\'') && t.ends_with('\''))
    {
        return Some(ConstraintValue::Str(t[1..t.len() - 1].to_string()));
    }
    None
}

fn extract_call_sequence(cfg: &Cfg, source: &str) -> Vec<(String, usize)> {
    let mut calls = Vec::new();
    let mut visited = HashSet::new();
    let mut queue = std::collections::VecDeque::new();
    queue.push_back(cfg.entry);

    while let Some(block_id) = queue.pop_front() {
        if !visited.insert(block_id) { continue; }
        if let Some(block) = cfg.blocks.get(block_id) {
            for stmt in &block.stmts {
                if let StmtKind::Call { callee_span, .. } = &stmt.kind {
                    let name = safe_slice(source, *callee_span).to_string();
                    calls.push((name, callee_span.0));
                }
            }
            match &block.terminator {
                Terminator::Goto(next) => queue.push_back(*next),
                Terminator::Branch { then_block, else_block, .. } => {
                    queue.push_back(*then_block);
                    queue.push_back(*else_block);
                }
                _ => {}
            }
        }
    }

    calls
}

fn call_matches(call: &(String, usize), pattern: &str) -> bool {
    let name = &call.0;
    let last = name.rsplit('.').next().unwrap_or(name);
    last.eq_ignore_ascii_case(pattern) || name.eq_ignore_ascii_case(pattern)
}

// ─── Precondition helper ────────────────────────────────────────────────────

trait PreconditionParamCheck {
    fn relates_to_param(&self, param: &str) -> bool;
}

impl PreconditionParamCheck for Precondition {
    fn relates_to_param(&self, param: &str) -> bool {
        match self {
            Precondition::ParamNonNull { param: name } => name == param,
            Precondition::ParamNonEmpty { param: name } => name == param,
            Precondition::ParamRange { param: name, .. } => name == param,
            Precondition::ParamMaxLength { param: name, .. } => name == param,
            _ => false,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn dead_param_detected() {
        let source = "def f(x, unused):\n    return x + 1\n";
        let issues = analyze_function(source, "test.py", Language::Python, 1);
        assert!(
            issues.iter().any(|i| i.code == DIM200 && i.message.contains("unused")),
            "should detect unused param: {:?}",
            issues
        );
    }

    #[test]
    fn used_param_not_flagged() {
        let source = "def f(x, y):\n    return x + y\n";
        let issues = analyze_function(source, "test.py", Language::Python, 1);
        assert!(
            !issues.iter().any(|i| i.code == DIM200),
            "should not flag used params: {:?}",
            issues
        );
    }

    #[test]
    fn literal_shadow_detected() {
        let source = "function f(offset) {\n    fetchData({offset: 50})\n}\n";
        let issues = analyze_function(source, "test.js", Language::TypeScript, 1);
        let shadows: Vec<_> = issues.iter().filter(|i| i.code == DIM201).collect();
        assert!(
            !shadows.is_empty(),
            "should detect literal shadowing variable: {:?}",
            issues
        );
    }

    #[test]
    fn division_by_zero_detected() {
        let source = "def f(x):\n    y = 0\n    z = x / 0\n    return z\n";
        let issues = analyze_function(source, "test.py", Language::Python, 1);
        assert!(
            issues.iter().any(|i| i.code == DIM213),
            "should detect division by zero: {:?}",
            issues
        );
    }

    #[test]
    fn null_literal_helpers() {
        assert!(is_null_literal("null"));
        assert!(is_null_literal("None"));
        assert!(is_null_literal("nil"));
        assert!(is_null_literal("undefined"));
        assert!(!is_null_literal("x"));
    }

    #[test]
    fn literal_value_detection() {
        assert!(is_literal_value("42"));
        assert!(is_literal_value("3.14"));
        assert!(is_literal_value("\"hello\""));
        assert!(is_literal_value("true"));
        assert!(is_literal_value("null"));
        assert!(!is_literal_value("myVar"));
        assert!(!is_literal_value("foo()"));
    }

    #[test]
    fn parse_literal_works() {
        assert!(matches!(parse_literal("42"), Some(ConstraintValue::Int(42))));
        assert!(matches!(parse_literal("true"), Some(ConstraintValue::Bool(true))));
        assert!(matches!(parse_literal("null"), Some(ConstraintValue::Null)));
        assert!(matches!(parse_literal("\"hi\""), Some(ConstraintValue::Str(_))));
        assert!(parse_literal("myVar").is_none());
    }

    #[test]
    fn write_without_read_detected() {
        let source = "def f(x):\n    y = x + 1\n    y = 42\n    return x\n";
        let issues = analyze_function(source, "test.py", Language::Python, 1);
        let dead_writes: Vec<_> = issues.iter().filter(|i| i.code == DIM202).collect();
        assert!(
            !dead_writes.is_empty(),
            "should detect write without read for y: {:?}",
            issues
        );
    }

    #[test]
    fn regression_test_generation() {
        let test = generate_regression_test_for_issue(
            "function divide(a, b) { return a / b; }",
            "math.js",
            1,
            DIM204,
            Language::TypeScript,
        );
        assert!(!test.is_empty());
        assert!(test.contains("divide"));
    }
}

/// Generate a regression test targeting a specific functional bug.
/// Returns test source code as a string (empty if no template matches).
pub fn generate_regression_test_for_issue(
    sym_source: &str,
    file: &str,
    line: u32,
    issue_code: &str,
    lang: Language,
) -> String {
    let fn_name = extract_function_name(sym_source, lang).unwrap_or_else(|| "targetFn".to_string());
    let module_path = file.trim_end_matches(".ts").trim_end_matches(".js")
        .trim_end_matches(".py").trim_end_matches(".rs");

    match (issue_code, lang) {
        // DIM200: dead parameter -- test that removing the unused param doesn't break callers
        (DIM200, Language::TypeScript | Language::Tsx) => format!(
            "import {{ {} }} from './{}';\n\n\
             describe('{} - dead parameter regression (line {})', () => {{\n\
               it('should work when unused param is omitted', () => {{\n\
                 expect(() => {}()).not.toThrow();\n\
               }});\n\
             }});\n",
            fn_name, module_path, fn_name, line, fn_name,
        ),
        (DIM200, Language::Python) => format!(
            "from {} import {}\n\n\
             def test_{}_dead_parameter():\n\
                 \"\"\"Regression: dead parameter at line {}\"\"\"\n\
                 try:\n\
                     {}()\n\
                 except TypeError:\n\
                     pass  # arity enforced\n",
            module_path.replace('/', "."), fn_name, fn_name, line, fn_name,
        ),
        // DIM203: uninitialized read -- test with edge-case inputs triggering the uninitialized path
        (DIM203, Language::TypeScript | Language::Tsx) => format!(
            "import {{ {} }} from './{}';\n\n\
             describe('{} - uninitialized path regression (line {})', () => {{\n\
               it('should handle null/undefined gracefully', () => {{\n\
                 expect(() => {}(null)).not.toThrow();\n\
                 expect(() => {}(undefined)).not.toThrow();\n\
               }});\n\
               it('should handle empty input', () => {{\n\
                 expect(() => {}('')).not.toThrow();\n\
               }});\n\
             }});\n",
            fn_name, module_path, fn_name, line, fn_name, fn_name, fn_name,
        ),
        (DIM203, Language::Python) => format!(
            "from {} import {}\n\n\
             def test_{}_uninitialized_path():\n\
                 \"\"\"Regression: uninitialized read at line {}\"\"\"\n\
                 try:\n\
                     {}(None)\n\
                 except (TypeError, UnboundLocalError):\n\
                     pass  # expected on uninitialized path\n",
            module_path.replace('/', "."), fn_name, fn_name, line, fn_name,
        ),
        // DIM204: constant condition (dead branch) -- test both sides of the branch
        (DIM204, Language::TypeScript | Language::Tsx) => format!(
            "import {{ {} }} from './{}';\n\n\
             describe('{} - dead branch regression (line {})', () => {{\n\
               it('should exercise both branches', () => {{\n\
                 const r1 = {}(true);\n\
                 const r2 = {}(false);\n\
                 expect(r1).toBeDefined();\n\
                 expect(r2).toBeDefined();\n\
               }});\n\
             }});\n",
            fn_name, module_path, fn_name, line, fn_name, fn_name,
        ),
        (DIM204, Language::Python) => format!(
            "from {} import {}\n\n\
             def test_{}_dead_branch():\n\
                 \"\"\"Regression: constant condition at line {}\"\"\"\n\
                 r1 = {}(True)\n\
                 r2 = {}(False)\n\
                 assert r1 is not None or r2 is not None\n",
            module_path.replace('/', "."), fn_name, fn_name, line, fn_name, fn_name,
        ),
        // DIM208: ignored error return -- test that errors are properly propagated
        (DIM208, Language::TypeScript | Language::Tsx) => format!(
            "import {{ {} }} from './{}';\n\n\
             describe('{} - error handling regression (line {})', () => {{\n\
               it('should propagate errors', async () => {{\n\
                 await expect({}('invalid')).rejects.toThrow();\n\
               }});\n\
             }});\n",
            fn_name, module_path, fn_name, line, fn_name,
        ),
        (DIM208, Language::Python) => format!(
            "import pytest\nfrom {} import {}\n\n\
             def test_{}_error_handling():\n\
                 \"\"\"Regression: ignored error at line {}\"\"\"\n\
                 with pytest.raises(Exception):\n\
                     {}('invalid')\n",
            module_path.replace('/', "."), fn_name, fn_name, line, fn_name,
        ),
        _ => String::new(),
    }
}

fn extract_function_name(source: &str, lang: Language) -> Option<String> {
    let patterns: &[&str] = match lang {
        Language::TypeScript | Language::Tsx => &[
            "function ", "const ", "let ", "export function ", "export const ",
            "async function ", "export async function ",
        ],
        Language::Python => &["def "],
        Language::Rust => &["fn ", "pub fn ", "pub(crate) fn "],
        Language::Go => &["func "],
        _ => &["function ", "def ", "fn "],
    };

    for pattern in patterns {
        if let Some(idx) = source.find(pattern) {
            let rest = &source[idx + pattern.len()..];
            let name_end = rest.find(|c: char| !c.is_alphanumeric() && c != '_').unwrap_or(rest.len());
            let name = &rest[..name_end];
            if !name.is_empty() && name.len() < 100 {
                return Some(name.to_string());
            }
        }
    }
    None
}
