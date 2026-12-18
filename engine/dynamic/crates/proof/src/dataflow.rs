//! Field-sensitive, SSA-based dataflow analysis engine.
//!
//! This is the core analysis that replaces CodeQL. Built on top of the CFG
//! and SSA modules, it tracks taint at the field level through the program,
//! with context-sensitive inter-procedural analysis.
//!
//! Key advantages over our previous tracer:
//! - SSA-based: every variable assigned once, so no aliasing confusion
//! - Field-sensitive: `user.name` and `user.id` tracked independently
//! - Constraint-aware: branch conditions narrow the taint set
//! - Integrated with the sandbox: taint paths are confirmed by execution

use crate::cfg::build_cfg;
use crate::ssa::{build_ssa, SsaCfg, SsaInst, SsaVar};
use wrkr_parser::Language;
use std::collections::{HashMap, HashSet, VecDeque};

/// Taint state for a single SSA variable.
#[derive(Debug, Clone)]
pub struct TaintFact {
    pub var: SsaVar,
    pub labels: HashSet<TaintLabel>,
    pub field_taints: HashMap<String, HashSet<TaintLabel>>,
}

/// A taint label identifies what kind of taint and where it came from.
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub struct TaintLabel {
    pub kind: TaintKind,
    pub source_span: (usize, usize),
    pub cwe: Option<u32>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum TaintKind {
    UserInput,
    Environment,
    FileSystem,
    Network,
    Database,
    Deserialized,
    CommandArg,
}

/// A confirmed taint flow: source → ... → sink.
#[derive(Debug, Clone)]
pub struct TaintFlow {
    pub source: TaintFlowPoint,
    pub sink: TaintFlowPoint,
    pub path: Vec<TaintFlowPoint>,
    pub sanitized: bool,
    pub cwes: Vec<u32>,
}

#[derive(Debug, Clone)]
pub struct TaintFlowPoint {
    pub var: String,
    pub block_id: usize,
    pub span: (usize, usize),
    pub description: String,
}

/// Default k-CFA depth for inter-procedural analysis.
const DEFAULT_KCFA_DEPTH: usize = 2;

/// Configuration for the taint analysis.
#[derive(Debug, Clone)]
pub struct TaintConfig {
    /// Source patterns: variable names / function calls that introduce taint.
    pub sources: Vec<SourcePattern>,
    /// Sink patterns: function calls where tainted data is dangerous.
    pub sinks: Vec<SinkPattern>,
    /// Sanitizer patterns: functions that remove taint.
    pub sanitizers: Vec<SanitizerPattern>,
    /// Propagation rules: how taint flows through function calls.
    pub propagators: Vec<PropagatorPattern>,
}

#[derive(Debug, Clone)]
pub struct SourcePattern {
    pub kind: TaintKind,
    pub cwes: Vec<u32>,
    pub match_rule: MatchRule,
}

#[derive(Debug, Clone)]
pub struct SinkPattern {
    pub cwes: Vec<u32>,
    pub match_rule: MatchRule,
    pub dangerous_arg_positions: Vec<usize>,
}

#[derive(Debug, Clone)]
pub struct SanitizerPattern {
    pub sanitizes_cwes: Vec<u32>,
    pub match_rule: MatchRule,
}

#[derive(Debug, Clone)]
pub struct PropagatorPattern {
    pub match_rule: MatchRule,
    /// Which args propagate taint to the return value.
    pub tainted_args_to_return: Vec<usize>,
    /// Which args propagate taint to other args (by index).
    pub tainted_args_to_args: Vec<(usize, usize)>,
}

/// How to match a function/variable against a pattern.
#[derive(Debug, Clone)]
pub enum MatchRule {
    /// Match by function name (e.g., "eval", "exec")
    FunctionName(String),
    /// Match by parameter name pattern (e.g., "req", "request")
    ParamName(String),
    /// Match by receiver + method (e.g., "request.body")
    ReceiverMethod { receiver_type: String, method: String },
    /// Match by module + function (e.g., "os.system")
    ModuleFunction { module: String, function: String },
}

/// Run field-sensitive taint analysis on a single function.
pub fn analyze_function(
    source: &str,
    lang: Language,
    config: &TaintConfig,
) -> Vec<TaintFlow> {
    let cfg = match build_cfg(source, lang) {
        Some(cfg) => cfg,
        None => return vec![],
    };

    let ssa = build_ssa(&cfg, source);
    let mut facts: HashMap<SsaVar, TaintFact> = HashMap::new();
    let mut flows = Vec::new();

    // Phase 1: Initialize taint from sources (parameters, specific calls)
    initialize_sources(&ssa, source, config, &mut facts);

    // Phase 2: Forward propagation through SSA
    propagate_taint(&ssa, source, config, &mut facts);

    // Phase 3: Check sinks (path-sensitive: skip flows on guarded paths)
    check_sinks_path_sensitive(&cfg, &ssa, source, config, &facts, &mut flows);

    flows
}

/// Analyze a function with a custom TaintConfig. Use when passing context-aware configs
/// from build_taint_config_from_context + merge_taint_configs.
#[inline(always)]
pub fn analyze_function_with_config(
    source: &str,
    lang: Language,
    config: &TaintConfig,
) -> Vec<TaintFlow> {
    analyze_function(source, lang, config)
}

/// Inter-procedural analysis: analyze multiple functions together.
/// Function bodies are provided as (name, source) pairs.
/// The engine builds summaries for each function, then re-analyzes
/// callers using callee summaries for precise cross-function taint.
pub fn analyze_interproc(
    functions: &[(&str, &str)],
    lang: Language,
    config: &TaintConfig,
) -> Vec<TaintFlow> {
    use crate::interprocedural::InterProcEngine;

    let mut engine = InterProcEngine::new(config.clone(), DEFAULT_KCFA_DEPTH);
    let mut all_flows = Vec::new();

    // Phase 1: Build summaries for all functions
    for &(name, source) in functions {
        engine.analyze_function(name, source, lang);
    }

    // Phase 2: Re-analyze each function using summaries for inter-proc calls
    for &(name, source) in functions {
        let cfg = match build_cfg(source, lang) {
            Some(cfg) => cfg,
            None => continue,
        };
        let ssa = build_ssa(&cfg, source);
        let mut facts: HashMap<SsaVar, TaintFact> = HashMap::new();

        initialize_sources(&ssa, source, config, &mut facts);
        let interproc_flows = propagate_taint_interproc(&ssa, source, config, &mut facts, &engine, name);
        all_flows.extend(interproc_flows);
        check_sinks_path_sensitive(&cfg, &ssa, source, config, &facts, &mut all_flows);
    }

    all_flows
}

/// Initialize taint facts from declared sources.
fn initialize_sources(
    ssa: &SsaCfg,
    source: &str,
    config: &TaintConfig,
    facts: &mut HashMap<SsaVar, TaintFact>,
) {
    // Check parameters against source patterns.
    // Create one taint label per CWE so that a single source can flow to
    // sinks of different vulnerability classes.
    for param in &ssa.params {
        for src_pattern in &config.sources {
            if matches_source(&param.name, &src_pattern.match_rule, source) {
                let fact = facts.entry(param.clone()).or_insert_with(|| TaintFact {
                    var: param.clone(),
                    labels: HashSet::new(),
                    field_taints: HashMap::new(),
                });
                for &cwe_id in &src_pattern.cwes {
                    fact.labels.insert(TaintLabel {
                        kind: src_pattern.kind,
                        source_span: (0, 0),
                        cwe: Some(cwe_id),
                    });
                }
            }
        }
    }
}

fn matches_source(var_name: &str, rule: &MatchRule, _source: &str) -> bool {
    match rule {
        MatchRule::ParamName(pattern) => {
            let lower = var_name.to_lowercase();
            let pat_lower = pattern.to_lowercase();
            lower.contains(&pat_lower)
        }
        MatchRule::FunctionName(name) => var_name == name,
        _ => false,
    }
}

/// Forward propagation: walk blocks in RPO, propagate taint through phi nodes
/// and instructions.
fn propagate_taint(
    ssa: &SsaCfg,
    source: &str,
    config: &TaintConfig,
    facts: &mut HashMap<SsaVar, TaintFact>,
) {
    let mut worklist: VecDeque<usize> = VecDeque::new();
    worklist.push_back(ssa.entry);
    let mut visited = HashSet::new();

    // BFS through blocks
    while let Some(block_id) = worklist.pop_front() {
        if !visited.insert(block_id) {
            continue;
        }

        if let Some(block) = ssa.blocks.get(block_id) {
            for inst in &block.insts {
                propagate_inst(inst, source, config, facts);
            }
        }

        if let Some(succs) = ssa.successors.get(&block_id) {
            for &s in succs {
                worklist.push_back(s);
            }
        }
    }

    // Fixed-point iteration for loops (phi nodes may need re-evaluation)
    let mut changed = true;
    let mut iterations = 0;
    while changed && iterations < 100 {
        changed = false;
        iterations += 1;

        for block in &ssa.blocks {
            for inst in &block.insts {
                if let SsaInst::Phi(phi) = inst {
                    let mut merged_labels = HashSet::new();
                    let mut merged_fields: HashMap<String, HashSet<TaintLabel>> = HashMap::new();

                    for (_, src_var) in &phi.sources {
                        if let Some(src_fact) = facts.get(src_var) {
                            merged_labels.extend(src_fact.labels.iter().cloned());
                            for (field, labels) in &src_fact.field_taints {
                                merged_fields.entry(field.clone())
                                    .or_default()
                                    .extend(labels.iter().cloned());
                            }
                        }
                    }

                    if !merged_labels.is_empty() {
                        let fact = facts.entry(phi.target.clone()).or_insert_with(|| TaintFact {
                            var: phi.target.clone(),
                            labels: HashSet::new(),
                            field_taints: HashMap::new(),
                        });
                        let old_size = fact.labels.len();
                        fact.labels.extend(merged_labels);
                        for (field, labels) in merged_fields {
                            fact.field_taints.entry(field).or_default().extend(labels);
                        }
                        if fact.labels.len() > old_size {
                            changed = true;
                        }
                    }
                }
            }
        }
    }
}

fn propagate_inst(
    inst: &SsaInst,
    source: &str,
    config: &TaintConfig,
    facts: &mut HashMap<SsaVar, TaintFact>,
) {
    match inst {
        SsaInst::Assign { target, uses, original_span } => {
            let mut merged = HashSet::new();
            let mut merged_fields: HashMap<String, HashSet<TaintLabel>> = HashMap::new();
            for u in uses {
                if let Some(fact) = facts.get(u) {
                    merged.extend(fact.labels.iter().cloned());
                    for (f, l) in &fact.field_taints {
                        merged_fields.entry(f.clone()).or_default().extend(l.iter().cloned());
                    }
                }
            }

            // When the RHS is a sanitizer call (e.g. `safe = parameterize(x)`),
            // strip the CWEs that the sanitizer covers from the propagated labels.
            if original_span.0 < original_span.1 && original_span.1 <= source.len() {
                let rhs_text = &source[original_span.0..original_span.1];
                for sanitizer in &config.sanitizers {
                    if rhs_matches(rhs_text, &sanitizer.match_rule) {
                        let sanitized: HashSet<u32> = sanitizer.sanitizes_cwes.iter().copied().collect();
                        merged.retain(|l| l.cwe.map_or(true, |c| !sanitized.contains(&c)));
                    }
                }
            }

            // Field-sensitive: if target looks like "obj" but the original text
            // is "obj.field = ...", store taint in field_taints of "obj".
            if !merged.is_empty() && original_span.0 < original_span.1 && original_span.1 <= source.len() {
                let full_text = &source[original_span.0..original_span.1];
                if let Some(eq_pos) = full_text.find('=') {
                    let lhs = full_text[..eq_pos].trim();
                    if let Some(dot_pos) = lhs.find('.') {
                        let obj_name = lhs[..dot_pos].trim();
                        let field_name = lhs[dot_pos + 1..].trim();
                        if !field_name.is_empty() {
                            // Store in the object's field_taints
                            let obj_var = facts.keys()
                                .find(|v| v.name == obj_name)
                                .cloned();
                            if let Some(ov) = obj_var {
                                let fact = facts.entry(ov.clone()).or_insert_with(|| TaintFact {
                                    var: ov,
                                    labels: HashSet::new(),
                                    field_taints: HashMap::new(),
                                });
                                fact.field_taints.entry(field_name.to_string())
                                    .or_default()
                                    .extend(merged.iter().cloned());
                            } else {
                                let ov = SsaVar { name: obj_name.to_string(), version: 0 };
                                let mut ft = HashMap::new();
                                ft.insert(field_name.to_string(), merged.clone());
                                facts.insert(ov.clone(), TaintFact {
                                    var: ov,
                                    labels: HashSet::new(),
                                    field_taints: ft,
                                });
                            }
                        }
                    }
                }
            }

            if !merged.is_empty() {
                facts.insert(target.clone(), TaintFact {
                    var: target.clone(),
                    labels: merged,
                    field_taints: merged_fields,
                });
            }
        }
        SsaInst::Declare { target, init_uses, .. } => {
            let mut merged = HashSet::new();
            for u in init_uses {
                if let Some(fact) = facts.get(u) {
                    merged.extend(fact.labels.iter().cloned());
                }
            }
            if !merged.is_empty() {
                facts.insert(target.clone(), TaintFact {
                    var: target.clone(),
                    labels: merged,
                    field_taints: HashMap::new(),
                });
            }
        }
        SsaInst::Call { callee_span, arg_uses, .. } => {
            if callee_span.0 < callee_span.1 && callee_span.1 <= source.len() {
                let callee_text = &source[callee_span.0..callee_span.1];

                // Check if this call is a sanitizer — strip matching CWE labels from args
                for sanitizer in &config.sanitizers {
                    if matches_sink(callee_text, &sanitizer.match_rule) {
                        let sanitized: HashSet<u32> = sanitizer.sanitizes_cwes.iter().copied().collect();
                        for arg in arg_uses {
                            if let Some(fact) = facts.get_mut(arg) {
                                fact.labels.retain(|l| l.cwe.map_or(true, |c| !sanitized.contains(&c)));
                            }
                        }
                    }
                }

                // Propagate taint from args through the call (conservative: any tainted arg
                // taints the return value unless sanitized)
                let mut return_labels = HashSet::new();
                let mut return_fields: HashMap<String, HashSet<TaintLabel>> = HashMap::new();
                for arg in arg_uses {
                    if let Some(fact) = facts.get(arg) {
                        return_labels.extend(fact.labels.iter().cloned());
                        for (f, l) in &fact.field_taints {
                            return_fields.entry(f.clone()).or_default().extend(l.iter().cloned());
                        }
                    }
                }
                if let Some(def) = inst.def() {
                    if !return_labels.is_empty() {
                        facts.insert(def.clone(), TaintFact {
                            var: def.clone(),
                            labels: return_labels.clone(),
                            field_taints: return_fields,
                        });
                    }
                }

                // Database read propagation: treat DB-fetch calls as introducing
                // CWE-79 taint (stored XSS). Data from DB is untrusted for HTML output.
                static DB_READS: &[&str] = &[
                    "fetchone", "fetchall", "fetchmany", "first", "one", "all",
                    "one_or_none", "scalar", "scalars", "get",
                ];
                if let Some(dot_pos) = callee_text.rfind('.') {
                    let method = &callee_text[dot_pos + 1..];
                    if DB_READS.iter().any(|m| method == *m) {
                        if let Some(def) = inst.def() {
                            let db_label = TaintLabel {
                                kind: TaintKind::Database,
                                source_span: (0, 0),
                                cwe: Some(79),
                            };
                            let fact = facts.entry(def.clone()).or_insert_with(|| TaintFact {
                                var: def.clone(),
                                labels: HashSet::new(),
                                field_taints: HashMap::new(),
                            });
                            fact.labels.insert(db_label);
                        }
                    }
                }

                // Collection mutation: receiver.append/extend/add/update/insert(tainted)
                // propagates taint TO the receiver variable.
                if !return_labels.is_empty() {
                    static MUTATORS: &[&str] = &[
                        "append", "extend", "add", "update", "insert",
                        "push", "push_back", "put", "set",
                    ];
                    if let Some(dot_pos) = callee_text.rfind('.') {
                        let method = &callee_text[dot_pos + 1..];
                        if MUTATORS.iter().any(|m| method == *m) {
                            let receiver_name = &callee_text[..dot_pos];
                            // Find the receiver variable in facts by name
                            let receiver_var = facts.keys()
                                .find(|v| v.name == receiver_name)
                                .cloned();
                            if let Some(rv) = receiver_var {
                                let fact = facts.entry(rv.clone()).or_insert_with(|| TaintFact {
                                    var: rv.clone(),
                                    labels: HashSet::new(),
                                    field_taints: HashMap::new(),
                                });
                                fact.labels.extend(return_labels);
                            } else {
                                // Create new fact for receiver
                                let rv = SsaVar { name: receiver_name.to_string(), version: 0 };
                                facts.insert(rv.clone(), TaintFact {
                                    var: rv,
                                    labels: return_labels,
                                    field_taints: HashMap::new(),
                                });
                            }
                        }
                    }
                }
            }
        }
        SsaInst::Phi(phi) => {
            let mut merged = HashSet::new();
            let mut merged_fields: HashMap<String, HashSet<TaintLabel>> = HashMap::new();
            for (_, src_var) in &phi.sources {
                if let Some(fact) = facts.get(src_var) {
                    merged.extend(fact.labels.iter().cloned());
                    for (f, l) in &fact.field_taints {
                        merged_fields.entry(f.clone()).or_default().extend(l.iter().cloned());
                    }
                }
            }
            if !merged.is_empty() {
                facts.insert(phi.target.clone(), TaintFact {
                    var: phi.target.clone(),
                    labels: merged,
                    field_taints: merged_fields,
                });
            }
        }
        _ => {}
    }
}

/// Path-sensitive sink checking: uses the CFG's dominator tree and branch
/// constraints to suppress taint flows on paths where a validation guard
/// protects the sink.
///
/// If a sink is in a block dominated by a branch whose constraint validates
/// the tainted variable (e.g. `if is_valid(x)` or `if x != null`), the flow
/// is marked as guarded and excluded.
fn check_sinks_path_sensitive(
    cfg: &crate::cfg::Cfg,
    ssa: &SsaCfg,
    source: &str,
    config: &TaintConfig,
    facts: &HashMap<SsaVar, TaintFact>,
    flows: &mut Vec<TaintFlow>,
) {
    use crate::cfg::Terminator;

    let dom = cfg.dominators();

    // Build a map: block_id → set of validation guards that dominate it.
    // A "guard" is a constraint from a Branch terminator that validates
    // a variable (NotNull, NonEmpty, TypeCheck, or a comparison).
    let mut guarded_vars: HashMap<usize, HashSet<String>> = HashMap::new();
    for block in &cfg.blocks {
        if let Terminator::Branch { condition, then_block, .. } = &block.terminator {
            if let Some(ref constraint) = condition.constraint {
                let vars = extract_guarded_vars(constraint);
                if !vars.is_empty() {
                    // All blocks dominated by the then_block are guarded
                    for target_block in &ssa.blocks {
                        if is_dominated_by(&dom, target_block.id, *then_block) {
                            guarded_vars.entry(target_block.id)
                                .or_default()
                                .extend(vars.iter().cloned());
                        }
                    }
                }
            }
        }
    }

    for block in &ssa.blocks {
        let block_guards = guarded_vars.get(&block.id);
        for inst in &block.insts {
            // Collect callee text, args, and span from both Call and Assign-with-call instructions
            let call_info: Vec<(&str, &[SsaVar], (usize, usize))> = match inst {
                SsaInst::Call { callee_span, arg_uses, original_span } => {
                    if callee_span.0 < callee_span.1 && callee_span.1 <= source.len() {
                        vec![(&source[callee_span.0..callee_span.1], arg_uses.as_slice(), *original_span)]
                    } else {
                        vec![]
                    }
                }
                SsaInst::Assign { uses, original_span, .. } if !uses.is_empty() => {
                    // For assignments like `result = session.execute(sql)`, scan
                    // the RHS text for sink call patterns and treat the uses as args.
                    if original_span.0 < original_span.1 && original_span.1 <= source.len() {
                        let rhs_text = &source[original_span.0..original_span.1];
                        let mut found = Vec::new();
                        for sink_pattern in &config.sinks {
                            if let MatchRule::FunctionName(name) = &sink_pattern.match_rule {
                                if rhs_text.contains(&format!(".{}(", name))
                                    || rhs_text.contains(&format!("{}(", name))
                                    || rhs_text.contains(&format!("::{}", name))
                                {
                                    found.push((name.as_str(), uses.as_slice(), *original_span));
                                }
                            }
                        }
                        found
                    } else {
                        vec![]
                    }
                }
                _ => vec![],
            };

            for (callee_text, arg_uses, original_span) in call_info {
                let full_text = if original_span.0 < original_span.1 && original_span.1 <= source.len() {
                    &source[original_span.0..original_span.1]
                } else { "" };

                for sink_pattern in &config.sinks {
                    if matches_sink(callee_text, &sink_pattern.match_rule) {
                        for arg in arg_uses {
                            if sink_pattern.cwes.contains(&89) && is_parameterized_usage(full_text, &arg.name) {
                                continue;
                            }
                            // Direct taint check
                            emit_taint_flow(arg, callee_text, block.id, original_span, block_guards, sink_pattern, facts, flows);

                            // Field-sensitive: if arg has field_taints and the
                            // call text references arg.field, emit a flow for
                            // the field's taint labels.
                            if let Some(fact) = facts.get(arg) {
                                for (field, field_labels) in &fact.field_taints {
                                    let field_access = format!("{}.{}", arg.name, field);
                                    if full_text.contains(&field_access) && !field_labels.is_empty() {
                                        let synthetic_var = SsaVar {
                                            name: field_access.clone(),
                                            version: arg.version,
                                        };
                                        let synthetic_fact = TaintFact {
                                            var: synthetic_var.clone(),
                                            labels: field_labels.clone(),
                                            field_taints: HashMap::new(),
                                        };
                                        let mut temp_facts = facts.clone();
                                        temp_facts.insert(synthetic_var.clone(), synthetic_fact);
                                        emit_taint_flow(&synthetic_var, callee_text, block.id, original_span, block_guards, sink_pattern, &temp_facts, flows);
                                    }
                                }
                            }
                        }
                    }
                }
            }
        }
    }
}

/// Check if a tainted variable is used only as a bind-parameter value in a
/// database execute call, not directly in the SQL string.
///
/// Safe:   `session.execute(stmt, {"key": tainted})`
/// Unsafe: `session.execute(f"SELECT {tainted}")` or `session.execute(sql + tainted)`
fn is_parameterized_usage(rhs_text: &str, var_name: &str) -> bool {
    // Must be an execute/query call
    let exec_pos = rhs_text.find(".execute(")
        .or_else(|| rhs_text.find("execute("));
    let exec_pos = match exec_pos {
        Some(p) => p,
        None => return false,
    };

    // Find opening paren of execute
    let paren_start = match rhs_text[exec_pos..].find('(') {
        Some(p) => exec_pos + p,
        None => return false,
    };

    // Find the second argument region (after first comma at the same depth)
    let mut depth = 0i32;
    let mut first_comma = None;
    for (i, ch) in rhs_text[paren_start..].char_indices() {
        match ch {
            '(' | '[' | '{' => depth += 1,
            ')' | ']' | '}' => { depth -= 1; if depth <= 0 { break; } }
            ',' if depth == 1 => { first_comma = Some(paren_start + i); break; }
            _ => {}
        }
    }

    let _second_arg_start = match first_comma {
        Some(pos) => pos + 1,
        None => return false, // Single arg — no bind params
    };

    // Check that the tainted var appears ONLY in the second-arg region
    let comma_pos = match first_comma {
        Some(pos) => pos,
        None => return false,
    };
    let first_arg = &rhs_text[paren_start + 1..comma_pos];
    if first_arg.contains(var_name) {
        // Variable is in the SQL string argument — not safe
        return false;
    }

    // Variable is only in bind-params region → safe
    true
}

fn emit_taint_flow(
    arg: &SsaVar,
    callee_text: &str,
    block_id: usize,
    original_span: (usize, usize),
    block_guards: Option<&HashSet<String>>,
    sink_pattern: &SinkPattern,
    facts: &HashMap<SsaVar, TaintFact>,
    flows: &mut Vec<TaintFlow>,
) {
    let Some(fact) = facts.get(arg) else { return };
    if fact.labels.is_empty() { return; }

    let is_guarded = block_guards.map_or(false, |guards| guards.contains(&arg.name));
    if is_guarded { return; }

    let cwes: Vec<u32> = fact.labels.iter()
        .filter_map(|l| l.cwe)
        .filter(|c| sink_pattern.cwes.contains(c))
        .collect();

    if cwes.is_empty() { return; }

    let source_point = fact.labels.iter().next().map(|l| {
        TaintFlowPoint {
            var: arg.name.clone(),
            block_id: 0,
            span: l.source_span,
            description: format!("tainted by {:?}", l.kind),
        }
    });

    flows.push(TaintFlow {
        source: source_point.unwrap_or(TaintFlowPoint {
            var: arg.name.clone(),
            block_id: 0,
            span: (0, 0),
            description: "unknown source".to_string(),
        }),
        sink: TaintFlowPoint {
            var: callee_text.to_string(),
            block_id,
            span: original_span,
            description: format!("sink: {}", callee_text),
        },
        path: vec![],
        sanitized: false,
        cwes,
    });
}

/// Extract variable names that a constraint validates (guards against misuse).
fn extract_guarded_vars(constraint: &crate::cfg::Constraint) -> HashSet<String> {
    use crate::cfg::{Constraint, VarRef};
    let mut vars = HashSet::new();
    match constraint {
        Constraint::NotNull(VarRef::Simple(name)) |
        Constraint::NonEmpty(VarRef::Simple(name)) => {
            vars.insert(name.clone());
        }
        Constraint::TypeCheck { var: VarRef::Simple(name), .. } => {
            vars.insert(name.clone());
        }
        Constraint::Compare { var: VarRef::Simple(name), .. } => {
            vars.insert(name.clone());
        }
        Constraint::And(a, b) => {
            vars.extend(extract_guarded_vars(a));
            vars.extend(extract_guarded_vars(b));
        }
        Constraint::Not(_) => {
            // `if not x` — x being checked means it's validated on the false path,
            // but we're conservative and don't count negation as a guard
        }
        _ => {}
    }
    vars
}

/// Check if `block` is dominated by `dominator` (i.e. every path from entry
/// to `block` goes through `dominator`).
fn is_dominated_by(dom: &HashMap<usize, usize>, block: usize, dominator: usize) -> bool {
    if block == dominator {
        return true;
    }
    let mut cur = block;
    for _ in 0..100 {
        match dom.get(&cur) {
            Some(&d) if d == dominator => return true,
            Some(&d) if d == cur => return false, // reached entry
            Some(&d) => cur = d,
            None => return false,
        }
    }
    false
}

/// Propagate taint using inter-procedural function summaries.
/// When a call instruction is encountered and a summary exists for the callee,
/// the summary is used to determine which args propagate to the return value
/// and which args hit sinks.
fn propagate_taint_interproc(
    ssa: &SsaCfg,
    source: &str,
    config: &TaintConfig,
    facts: &mut HashMap<SsaVar, TaintFact>,
    engine: &crate::interprocedural::InterProcEngine,
    _caller_name: &str,
) -> Vec<TaintFlow> {
    use crate::interprocedural::CallContext;

    let mut detected_flows = Vec::new();
    let mut worklist: VecDeque<usize> = VecDeque::new();
    worklist.push_back(ssa.entry);
    let mut visited = HashSet::new();

    while let Some(block_id) = worklist.pop_front() {
        if !visited.insert(block_id) {
            continue;
        }

        if let Some(block) = ssa.blocks.get(block_id) {
            for inst in &block.insts {
                match inst {
                    SsaInst::Call { callee_span, arg_uses, .. } => {
                        if callee_span.0 < callee_span.1 && callee_span.1 <= source.len() {
                            let callee_text = &source[callee_span.0..callee_span.1];

                            if let Some(summary) = engine.get_summary(callee_text) {
                                let arg_taints: Vec<Option<&TaintFact>> = arg_uses.iter()
                                    .map(|a| facts.get(a))
                                    .collect();

                                let ctx = CallContext::empty();
                                let result = engine.apply_at_callsite(summary, &arg_taints, &ctx);

                                // Collect inter-procedural sink flows
                                detected_flows.extend(result.detected_flows);

                                // Propagate return taint
                                if let Some(def) = inst.def() {
                                    if !result.return_taint.is_empty() {
                                        facts.insert(def.clone(), TaintFact {
                                            var: def.clone(),
                                            labels: result.return_taint,
                                            field_taints: result.return_field_taints,
                                        });
                                    }
                                }
                            } else {
                                propagate_inst(inst, source, config, facts);
                            }
                        }
                    }
                    _ => {
                        propagate_inst(inst, source, config, facts);
                    }
                }
            }
        }

        if let Some(succs) = ssa.successors.get(&block_id) {
            for &s in succs {
                worklist.push_back(s);
            }
        }
    }

    detected_flows
}

fn matches_sink(callee: &str, rule: &MatchRule) -> bool {
    match rule {
        MatchRule::FunctionName(name) => {
            callee == name
                || callee.ends_with(&format!(".{}", name))
                || callee.ends_with(&format!("::{}", name))
                || callee.ends_with(&format!("->{}", name))
        }
        MatchRule::ModuleFunction { module, function } => {
            callee.contains(module) && callee.ends_with(function)
        }
        _ => false,
    }
}

/// Match a function name within an RHS expression like `parameterize(data)`.
/// The expression text may include arguments, so we check for `name(` patterns.
fn rhs_matches(rhs: &str, rule: &MatchRule) -> bool {
    match rule {
        MatchRule::FunctionName(name) => {
            rhs == name.as_str()
                || rhs.starts_with(&format!("{}(", name))
                || rhs.contains(&format!(".{}(", name))
                || rhs.contains(&format!("::{}(", name))
                || rhs.contains(&format!("->{}(", name))
        }
        _ => matches_sink(rhs, rule),
    }
}

/// Minimal base config with ~20 universal patterns. Used as the seed when merging
/// with context-derived config. Language-agnostic sources, sinks, and sanitizers.
pub fn minimal_base_config() -> TaintConfig {
    TaintConfig {
        sources: vec![
            SourcePattern {
                kind: TaintKind::UserInput,
                cwes: vec![89, 78, 79, 22, 94, 117, 502, 918, 1333],
                match_rule: MatchRule::ParamName("input".to_string()),
            },
            SourcePattern {
                kind: TaintKind::UserInput,
                cwes: vec![89, 78, 79, 22, 94, 117, 502, 918, 1333],
                match_rule: MatchRule::ParamName("data".to_string()),
            },
            SourcePattern {
                kind: TaintKind::UserInput,
                cwes: vec![89, 78, 79, 22, 94, 117, 502, 918, 1333],
                match_rule: MatchRule::ParamName("request".to_string()),
            },
            SourcePattern {
                kind: TaintKind::UserInput,
                cwes: vec![89, 78, 79, 22, 94, 117, 502, 918, 1333],
                match_rule: MatchRule::ParamName("query".to_string()),
            },
        ],
        sinks: vec![
            SinkPattern {
                cwes: vec![94],
                match_rule: MatchRule::FunctionName("eval".to_string()),
                dangerous_arg_positions: vec![0],
            },
            SinkPattern {
                cwes: vec![94],
                match_rule: MatchRule::FunctionName("exec".to_string()),
                dangerous_arg_positions: vec![0],
            },
            SinkPattern {
                cwes: vec![78],
                match_rule: MatchRule::FunctionName("system".to_string()),
                dangerous_arg_positions: vec![0],
            },
        ],
        sanitizers: vec![
            SanitizerPattern {
                sanitizes_cwes: vec![79],
                match_rule: MatchRule::FunctionName("escape".to_string()),
            },
            SanitizerPattern {
                sanitizes_cwes: vec![79],
                match_rule: MatchRule::FunctionName("encode".to_string()),
            },
            SanitizerPattern {
                sanitizes_cwes: vec![89, 79],
                match_rule: MatchRule::FunctionName("sanitize".to_string()),
            },
        ],
        propagators: vec![],
    }
}

/// Build taint config from import context. Patterns are DERIVED from what the code
/// actually imports and uses, not assumed. Call merge_taint_configs with minimal_base_config.
pub fn build_taint_config_from_context(
    imports: &HashMap<String, Vec<String>>,
    lang: Language,
) -> TaintConfig {
    let mut sources = Vec::new();
    let mut sinks = Vec::new();
    let mut sanitizers = Vec::new();

    let has_module = |name: &str| {
        imports.keys().any(|k| k == name || k.starts_with(&format!("{}.", name)))
    };

    let cwes_web: Vec<u32> = vec![89, 78, 79, 22, 94, 117, 502, 918, 1333];

    // Express → req (req.body, req.params, req.query flow from tainted req)
    if has_module("express") {
        sources.push(SourcePattern {
            kind: TaintKind::UserInput,
            cwes: cwes_web.clone(),
            match_rule: MatchRule::ParamName("req".to_string()),
        });
    }

    // Flask → request.args, request.form, request.json
    if has_module("flask") {
        sources.extend([
            SourcePattern { kind: TaintKind::UserInput, cwes: cwes_web.clone(), match_rule: MatchRule::ParamName("request".to_string()) },
            SourcePattern { kind: TaintKind::UserInput, cwes: cwes_web.clone(), match_rule: MatchRule::FunctionName("request.args.get".to_string()) },
            SourcePattern { kind: TaintKind::UserInput, cwes: cwes_web.clone(), match_rule: MatchRule::FunctionName("request.form.get".to_string()) },
            SourcePattern { kind: TaintKind::UserInput, cwes: cwes_web.clone(), match_rule: MatchRule::FunctionName("request.json".to_string()) },
        ]);
    }

    // Django → request.GET, request.POST
    if has_module("django") {
        sources.extend([
            SourcePattern { kind: TaintKind::UserInput, cwes: cwes_web.clone(), match_rule: MatchRule::FunctionName("request.GET.get".to_string()) },
            SourcePattern { kind: TaintKind::UserInput, cwes: cwes_web.clone(), match_rule: MatchRule::FunctionName("request.POST.get".to_string()) },
        ]);
    }

    // SQL drivers → query, execute sinks
    if has_module("mysql") || has_module("pg") || has_module("sqlite3") || has_module("sqlalchemy")
        || has_module("sequelize") || has_module("knex") || has_module("prisma")
    {
        sinks.extend([
            SinkPattern { cwes: vec![89], match_rule: MatchRule::FunctionName("query".to_string()), dangerous_arg_positions: vec![0] },
            SinkPattern { cwes: vec![89], match_rule: MatchRule::FunctionName("execute".to_string()), dangerous_arg_positions: vec![0] },
        ]);
    }

    // Command injection
    if has_module("child_process") || has_module("subprocess") || has_module("os") {
        sinks.extend([
            SinkPattern { cwes: vec![78], match_rule: MatchRule::FunctionName("exec".to_string()), dangerous_arg_positions: vec![0] },
            SinkPattern { cwes: vec![78], match_rule: MatchRule::FunctionName("system".to_string()), dangerous_arg_positions: vec![0] },
            SinkPattern { cwes: vec![78], match_rule: MatchRule::FunctionName("spawn".to_string()), dangerous_arg_positions: vec![0] },
            SinkPattern { cwes: vec![78], match_rule: MatchRule::FunctionName("execSync".to_string()), dangerous_arg_positions: vec![0] },
            SinkPattern { cwes: vec![78], match_rule: MatchRule::ModuleFunction { module: "os".into(), function: "system".into() }, dangerous_arg_positions: vec![0] },
            SinkPattern { cwes: vec![78], match_rule: MatchRule::ModuleFunction { module: "subprocess".into(), function: "run".into() }, dangerous_arg_positions: vec![0] },
        ]);
    }

    // Path traversal
    if has_module("fs") || has_module("io") || has_module("pathlib") {
        sinks.extend([
            SinkPattern { cwes: vec![22], match_rule: MatchRule::FunctionName("open".to_string()), dangerous_arg_positions: vec![0] },
            SinkPattern { cwes: vec![22], match_rule: MatchRule::FunctionName("readFile".to_string()), dangerous_arg_positions: vec![0] },
            SinkPattern { cwes: vec![22], match_rule: MatchRule::FunctionName("read_file".to_string()), dangerous_arg_positions: vec![0] },
        ]);
    }

    TaintConfig {
        sources,
        sinks,
        sanitizers,
        propagators: vec![],
    }
}

/// Merge base and context-derived configs. Deduplicates patterns. Base is the seed.
pub fn merge_taint_configs(base: &TaintConfig, context: &TaintConfig) -> TaintConfig {
    fn rule_key(r: &MatchRule) -> String {
        match r {
            MatchRule::ParamName(s) => format!("param:{}", s),
            MatchRule::FunctionName(s) => format!("fn:{}", s),
            MatchRule::ReceiverMethod { receiver_type, method } => format!("rcv:{}:{}", receiver_type, method),
            MatchRule::ModuleFunction { module, function } => format!("mod:{}:{}", module, function),
        }
    }

    let mut seen_sources = base.sources.iter().map(|s| rule_key(&s.match_rule)).collect::<HashSet<_>>();
    let mut seen_sinks = base.sinks.iter().map(|s| rule_key(&s.match_rule)).collect::<HashSet<_>>();
    let mut seen_sanitizers = base.sanitizers.iter().map(|s| rule_key(&s.match_rule)).collect::<HashSet<_>>();

    let mut sources = base.sources.clone();
    for s in &context.sources {
        let k = rule_key(&s.match_rule);
        if seen_sources.insert(k) {
            sources.push(s.clone());
        }
    }

    let mut sinks = base.sinks.clone();
    for s in &context.sinks {
        let k = rule_key(&s.match_rule);
        if seen_sinks.insert(k) {
            sinks.push(s.clone());
        }
    }

    let mut sanitizers = base.sanitizers.clone();
    for s in &context.sanitizers {
        let k = rule_key(&s.match_rule);
        if seen_sanitizers.insert(k) {
            sanitizers.push(s.clone());
        }
    }

    TaintConfig {
        sources,
        sinks,
        sanitizers,
        propagators: base.propagators.clone(),
    }
}

/// Build a taint configuration for the vulnerability benchmark suite.
/// Extends default_web_config with CWE-502 (deserialization) and CWE-798 (hardcoded credentials).
pub fn benchmark_taint_config() -> TaintConfig {
    let mut config = default_web_config();

    // CWE-502: Deserialization — sources and sinks
    config.sources.extend([
        SourcePattern {
            kind: TaintKind::Deserialized,
            cwes: vec![502],
            match_rule: MatchRule::ParamName("data".to_string()),
        },
        SourcePattern {
            kind: TaintKind::Deserialized,
            cwes: vec![502],
            match_rule: MatchRule::ParamName("payload".to_string()),
        },
        SourcePattern {
            kind: TaintKind::Deserialized,
            cwes: vec![502],
            match_rule: MatchRule::ParamName("input".to_string()),
        },
    ]);
    config.sinks.extend([
        SinkPattern {
            cwes: vec![502],
            match_rule: MatchRule::ModuleFunction {
                module: "pickle".to_string(),
                function: "loads".to_string(),
            },
            dangerous_arg_positions: vec![0],
        },
        SinkPattern {
            cwes: vec![502],
            match_rule: MatchRule::ModuleFunction {
                module: "yaml".to_string(),
                function: "unsafe_load".to_string(),
            },
            dangerous_arg_positions: vec![0],
        },
        SinkPattern {
            cwes: vec![502],
            match_rule: MatchRule::FunctionName("eval".to_string()),
            dangerous_arg_positions: vec![0],
        },
    ]);

    // CWE-798: Hardcoded credentials — param that may hold credentials flowing to connect
    config.sources.extend([
        SourcePattern {
            kind: TaintKind::UserInput,
            cwes: vec![798],
            match_rule: MatchRule::ParamName("credentials".to_string()),
        },
        SourcePattern {
            kind: TaintKind::UserInput,
            cwes: vec![798],
            match_rule: MatchRule::ParamName("password".to_string()),
        },
    ]);
    config.sinks.push(SinkPattern {
        cwes: vec![798],
        match_rule: MatchRule::FunctionName("connect".to_string()),
        dangerous_arg_positions: vec![0],
    });

    config
}

/// Build a default taint configuration that covers common web vulnerabilities.
/// FALLBACK: Used when no import context is available. Prefer context-aware config
/// via build_taint_config_from_context + merge_taint_configs + minimal_base_config.
pub fn default_web_config() -> TaintConfig {
    TaintConfig {
        sources: vec![
            SourcePattern {
                kind: TaintKind::UserInput,
                cwes: vec![89, 78, 79, 22, 94, 117, 502, 918, 1333],
                match_rule: MatchRule::ParamName("req".to_string()),
            },
            SourcePattern {
                kind: TaintKind::UserInput,
                cwes: vec![89, 78, 79, 22, 94, 117, 502, 918, 1333],
                match_rule: MatchRule::ParamName("request".to_string()),
            },
            SourcePattern {
                kind: TaintKind::UserInput,
                cwes: vec![89, 78, 79, 22, 94, 117, 502, 918, 1333],
                match_rule: MatchRule::ParamName("input".to_string()),
            },
            SourcePattern {
                kind: TaintKind::UserInput,
                cwes: vec![89, 78, 79, 22, 94, 117, 502, 918, 1333],
                match_rule: MatchRule::ParamName("body".to_string()),
            },
            SourcePattern {
                kind: TaintKind::UserInput,
                cwes: vec![89, 78, 79, 22, 94, 117, 502, 918, 1333],
                match_rule: MatchRule::ParamName("query".to_string()),
            },
            SourcePattern {
                kind: TaintKind::UserInput,
                cwes: vec![89, 78, 79, 22, 94, 117, 502, 918, 1333],
                match_rule: MatchRule::ParamName("params".to_string()),
            },
            // FastAPI/Django form/model inputs
            SourcePattern {
                kind: TaintKind::UserInput,
                cwes: vec![89, 78, 79, 22, 94, 117, 502, 918, 1333],
                match_rule: MatchRule::ParamName("user_in".to_string()),
            },
            SourcePattern {
                kind: TaintKind::UserInput,
                cwes: vec![89, 78, 79, 22, 94, 117, 502, 918, 1333],
                match_rule: MatchRule::ParamName("user_create".to_string()),
            },
            SourcePattern {
                kind: TaintKind::UserInput,
                cwes: vec![89, 78, 79, 22, 94, 117, 502, 918, 1333],
                match_rule: MatchRule::ParamName("user_update".to_string()),
            },
            SourcePattern {
                kind: TaintKind::UserInput,
                cwes: vec![89, 78, 79, 22, 94, 117, 502, 918, 1333],
                match_rule: MatchRule::ParamName("form_data".to_string()),
            },
            SourcePattern {
                kind: TaintKind::UserInput,
                cwes: vec![89, 78, 79, 22, 94, 117, 502, 918, 1333],
                match_rule: MatchRule::ParamName("data".to_string()),
            },
            SourcePattern {
                kind: TaintKind::UserInput,
                cwes: vec![89, 78, 79, 22, 94, 117, 502, 918, 1333],
                match_rule: MatchRule::ParamName("payload".to_string()),
            },
            SourcePattern {
                kind: TaintKind::Environment,
                cwes: vec![78],
                match_rule: MatchRule::FunctionName("getenv".to_string()),
            },
            // Common web parameter names that carry user input
            SourcePattern {
                kind: TaintKind::UserInput,
                cwes: vec![89, 78, 79, 22, 94, 117, 502, 918, 1333],
                match_rule: MatchRule::ParamName("email".to_string()),
            },
            SourcePattern {
                kind: TaintKind::UserInput,
                cwes: vec![89, 78, 79, 22, 94, 117, 502, 918, 1333],
                match_rule: MatchRule::ParamName("password".to_string()),
            },
            SourcePattern {
                kind: TaintKind::UserInput,
                cwes: vec![89, 78, 79, 22, 94, 117, 502, 918, 1333],
                match_rule: MatchRule::ParamName("path".to_string()),
            },
            SourcePattern {
                kind: TaintKind::UserInput,
                cwes: vec![89, 78, 79, 22, 94, 117, 502, 918, 1333],
                match_rule: MatchRule::ParamName("format".to_string()),
            },
            SourcePattern {
                kind: TaintKind::UserInput,
                cwes: vec![89, 78, 79, 22, 94, 117, 502, 918, 1333],
                match_rule: MatchRule::ParamName("expression".to_string()),
            },
            SourcePattern {
                kind: TaintKind::UserInput,
                cwes: vec![89, 78, 79, 22, 94, 117, 502, 918, 1333],
                match_rule: MatchRule::ParamName("pattern".to_string()),
            },
            SourcePattern {
                kind: TaintKind::UserInput,
                cwes: vec![89, 78, 79, 22, 94, 117, 502, 918, 1333],
                match_rule: MatchRule::ParamName("action".to_string()),
            },
            SourcePattern {
                kind: TaintKind::UserInput,
                cwes: vec![89, 78, 79, 22, 94, 117, 502, 918, 1333],
                match_rule: MatchRule::ParamName("note".to_string()),
            },
            SourcePattern {
                kind: TaintKind::UserInput,
                cwes: vec![89, 78, 79, 22, 94, 117, 502, 918, 1333],
                match_rule: MatchRule::ParamName("message".to_string()),
            },
            SourcePattern {
                kind: TaintKind::UserInput,
                cwes: vec![89, 78, 79, 22, 94, 117, 502, 918, 1333],
                match_rule: MatchRule::ParamName("url".to_string()),
            },
            SourcePattern {
                kind: TaintKind::UserInput,
                cwes: vec![89, 78, 79, 22, 94, 117, 502, 918, 1333],
                match_rule: MatchRule::ParamName("name".to_string()),
            },
            SourcePattern {
                kind: TaintKind::UserInput,
                cwes: vec![89, 78, 79, 22, 94, 117, 502, 918, 1333],
                match_rule: MatchRule::ParamName("value".to_string()),
            },
            SourcePattern {
                kind: TaintKind::UserInput,
                cwes: vec![89, 78, 79, 22, 94, 117, 502, 918, 1333],
                match_rule: MatchRule::ParamName("user_id".to_string()),
            },
            // Framework-specific source patterns
            SourcePattern { kind: TaintKind::UserInput, cwes: vec![89, 78, 79, 22, 94, 117, 502, 918, 1333], match_rule: MatchRule::ParamName("username".to_string()) },
            SourcePattern { kind: TaintKind::UserInput, cwes: vec![89, 78, 79, 22, 94, 117, 502, 918, 1333], match_rule: MatchRule::ParamName("filename".to_string()) },
            SourcePattern { kind: TaintKind::UserInput, cwes: vec![89, 78, 79, 22, 94, 117, 502, 918, 1333], match_rule: MatchRule::ParamName("filepath".to_string()) },
            SourcePattern { kind: TaintKind::UserInput, cwes: vec![89, 78, 79, 22, 94, 117, 502, 918, 1333], match_rule: MatchRule::ParamName("file_path".to_string()) },
            SourcePattern { kind: TaintKind::UserInput, cwes: vec![89, 78, 79, 22, 94, 117, 502, 918, 1333], match_rule: MatchRule::ParamName("search".to_string()) },
            SourcePattern { kind: TaintKind::UserInput, cwes: vec![89, 78, 79, 22, 94, 117, 502, 918, 1333], match_rule: MatchRule::ParamName("filter".to_string()) },
            SourcePattern { kind: TaintKind::UserInput, cwes: vec![89, 78, 79, 22, 94, 117, 502, 918, 1333], match_rule: MatchRule::ParamName("sort".to_string()) },
            SourcePattern { kind: TaintKind::UserInput, cwes: vec![89, 78, 79, 22, 94, 117, 502, 918, 1333], match_rule: MatchRule::ParamName("order_by".to_string()) },
            SourcePattern { kind: TaintKind::UserInput, cwes: vec![89, 78, 79, 22, 94, 117, 502, 918, 1333], match_rule: MatchRule::ParamName("redirect_url".to_string()) },
            SourcePattern { kind: TaintKind::UserInput, cwes: vec![89, 78, 79, 22, 94, 117, 502, 918, 1333], match_rule: MatchRule::ParamName("next".to_string()) },
            SourcePattern { kind: TaintKind::UserInput, cwes: vec![89, 78, 79, 22, 94, 117, 502, 918, 1333], match_rule: MatchRule::ParamName("callback".to_string()) },
            SourcePattern { kind: TaintKind::UserInput, cwes: vec![89, 78, 79, 22, 94, 117, 502, 918, 1333], match_rule: MatchRule::ParamName("cmd".to_string()) },
            SourcePattern { kind: TaintKind::UserInput, cwes: vec![89, 78, 79, 22, 94, 117, 502, 918, 1333], match_rule: MatchRule::ParamName("command".to_string()) },
            SourcePattern { kind: TaintKind::UserInput, cwes: vec![89, 78, 79, 22, 94, 117, 502, 918, 1333], match_rule: MatchRule::ParamName("sql".to_string()) },
            SourcePattern { kind: TaintKind::UserInput, cwes: vec![89, 78, 79, 22, 94, 117, 502, 918, 1333], match_rule: MatchRule::ParamName("template".to_string()) },
            SourcePattern { kind: TaintKind::UserInput, cwes: vec![89, 78, 79, 22, 94, 117, 502, 918, 1333], match_rule: MatchRule::ParamName("content".to_string()) },
            SourcePattern { kind: TaintKind::UserInput, cwes: vec![89, 78, 79, 22, 94, 117, 502, 918, 1333], match_rule: MatchRule::ParamName("title".to_string()) },
            SourcePattern { kind: TaintKind::UserInput, cwes: vec![89, 78, 79, 22, 94, 117, 502, 918, 1333], match_rule: MatchRule::ParamName("description".to_string()) },
            SourcePattern { kind: TaintKind::UserInput, cwes: vec![89, 78, 79, 22, 94, 117, 502, 918, 1333], match_rule: MatchRule::ParamName("comment".to_string()) },
            SourcePattern { kind: TaintKind::UserInput, cwes: vec![89, 78, 79, 22, 94, 117, 502, 918, 1333], match_rule: MatchRule::ParamName("text".to_string()) },
            SourcePattern { kind: TaintKind::UserInput, cwes: vec![89, 78, 79, 22, 94, 117, 502, 918, 1333], match_rule: MatchRule::ParamName("token".to_string()) },
            SourcePattern { kind: TaintKind::UserInput, cwes: vec![89, 78, 79, 22, 94, 117, 502, 918, 1333], match_rule: MatchRule::ParamName("id".to_string()) },
            SourcePattern { kind: TaintKind::UserInput, cwes: vec![89, 78, 79, 22, 94, 117, 502, 918, 1333], match_rule: MatchRule::ParamName("item_id".to_string()) },
            SourcePattern { kind: TaintKind::UserInput, cwes: vec![89, 78, 79, 22, 94, 117, 502, 918, 1333], match_rule: MatchRule::ParamName("page".to_string()) },
            SourcePattern { kind: TaintKind::UserInput, cwes: vec![89, 78, 79, 22, 94, 117, 502, 918, 1333], match_rule: MatchRule::ParamName("limit".to_string()) },
            SourcePattern { kind: TaintKind::UserInput, cwes: vec![89, 78, 79, 22, 94, 117, 502, 918, 1333], match_rule: MatchRule::ParamName("offset".to_string()) },
            SourcePattern { kind: TaintKind::UserInput, cwes: vec![89, 78, 79, 22, 94, 117, 502, 918, 1333], match_rule: MatchRule::ParamName("host".to_string()) },
            SourcePattern { kind: TaintKind::UserInput, cwes: vec![89, 78, 79, 22, 94, 117, 502, 918, 1333], match_rule: MatchRule::ParamName("ip".to_string()) },
            SourcePattern { kind: TaintKind::UserInput, cwes: vec![89, 78, 79, 22, 94, 117, 502, 918, 1333], match_rule: MatchRule::ParamName("address".to_string()) },
            SourcePattern { kind: TaintKind::UserInput, cwes: vec![89, 78, 79, 22, 94, 117, 502, 918, 1333], match_rule: MatchRule::ParamName("header".to_string()) },
            SourcePattern { kind: TaintKind::UserInput, cwes: vec![89, 78, 79, 22, 94, 117, 502, 918, 1333], match_rule: MatchRule::ParamName("cookie".to_string()) },
            // Function-call sources (framework request objects)
            SourcePattern { kind: TaintKind::UserInput, cwes: vec![89, 78, 79, 22, 94, 117, 502, 918, 1333], match_rule: MatchRule::FunctionName("request.args.get".to_string()) },
            SourcePattern { kind: TaintKind::UserInput, cwes: vec![89, 78, 79, 22, 94, 117, 502, 918, 1333], match_rule: MatchRule::FunctionName("request.form.get".to_string()) },
            SourcePattern { kind: TaintKind::UserInput, cwes: vec![89, 78, 79, 22, 94, 117, 502, 918, 1333], match_rule: MatchRule::FunctionName("request.json".to_string()) },
            SourcePattern { kind: TaintKind::UserInput, cwes: vec![89, 78, 79, 22, 94, 117, 502, 918, 1333], match_rule: MatchRule::FunctionName("request.get_json".to_string()) },
            SourcePattern { kind: TaintKind::UserInput, cwes: vec![89, 78, 79, 22, 94, 117, 502, 918, 1333], match_rule: MatchRule::FunctionName("request.GET.get".to_string()) },
            SourcePattern { kind: TaintKind::UserInput, cwes: vec![89, 78, 79, 22, 94, 117, 502, 918, 1333], match_rule: MatchRule::FunctionName("request.POST.get".to_string()) },
            SourcePattern { kind: TaintKind::UserInput, cwes: vec![89, 78, 79, 22, 94, 117, 502, 918, 1333], match_rule: MatchRule::FunctionName("req.query".to_string()) },
            SourcePattern { kind: TaintKind::UserInput, cwes: vec![89, 78, 79, 22, 94, 117, 502, 918, 1333], match_rule: MatchRule::FunctionName("req.body".to_string()) },
            SourcePattern { kind: TaintKind::UserInput, cwes: vec![89, 78, 79, 22, 94, 117, 502, 918, 1333], match_rule: MatchRule::FunctionName("req.params".to_string()) },
            SourcePattern { kind: TaintKind::UserInput, cwes: vec![89, 78, 79, 22, 94, 117, 502, 918, 1333], match_rule: MatchRule::FunctionName("req.headers".to_string()) },
            SourcePattern { kind: TaintKind::UserInput, cwes: vec![89, 78, 79, 22, 94, 117, 502, 918, 1333], match_rule: MatchRule::FunctionName("req.cookies".to_string()) },
        ],
        sinks: vec![
            SinkPattern {
                cwes: vec![89],
                match_rule: MatchRule::FunctionName("execute".to_string()),
                dangerous_arg_positions: vec![0],
            },
            SinkPattern {
                cwes: vec![89],
                match_rule: MatchRule::FunctionName("query".to_string()),
                dangerous_arg_positions: vec![0],
            },
            SinkPattern {
                cwes: vec![78],
                match_rule: MatchRule::FunctionName("system".to_string()),
                dangerous_arg_positions: vec![0],
            },
            SinkPattern {
                cwes: vec![78],
                match_rule: MatchRule::FunctionName("exec".to_string()),
                dangerous_arg_positions: vec![0],
            },
            SinkPattern {
                cwes: vec![79],
                match_rule: MatchRule::FunctionName("innerHTML".to_string()),
                dangerous_arg_positions: vec![0],
            },
            SinkPattern {
                cwes: vec![22],
                match_rule: MatchRule::FunctionName("open".to_string()),
                dangerous_arg_positions: vec![0],
            },
            // SQLAlchemy/SQLModel sinks
            SinkPattern {
                cwes: vec![89],
                match_rule: MatchRule::FunctionName("add".to_string()),
                dangerous_arg_positions: vec![0],
            },
            SinkPattern {
                cwes: vec![89],
                match_rule: MatchRule::FunctionName("executemany".to_string()),
                dangerous_arg_positions: vec![0],
            },
            SinkPattern {
                cwes: vec![79],
                match_rule: MatchRule::FunctionName("render_template_string".to_string()),
                dangerous_arg_positions: vec![0],
            },
            SinkPattern {
                cwes: vec![79],
                match_rule: MatchRule::FunctionName("Markup".to_string()),
                dangerous_arg_positions: vec![0],
            },
            SinkPattern {
                cwes: vec![78],
                match_rule: MatchRule::FunctionName("call".to_string()),
                dangerous_arg_positions: vec![0],
            },
            SinkPattern {
                cwes: vec![78],
                match_rule: MatchRule::FunctionName("run".to_string()),
                dangerous_arg_positions: vec![0],
            },
            SinkPattern {
                cwes: vec![78],
                match_rule: MatchRule::FunctionName("Popen".to_string()),
                dangerous_arg_positions: vec![0],
            },
            SinkPattern {
                cwes: vec![78],
                match_rule: MatchRule::FunctionName("eval".to_string()),
                dangerous_arg_positions: vec![0],
            },
            SinkPattern {
                cwes: vec![22],
                match_rule: MatchRule::FunctionName("join".to_string()),
                dangerous_arg_positions: vec![0],
            },
            SinkPattern {
                cwes: vec![22],
                match_rule: MatchRule::FunctionName("send_file".to_string()),
                dangerous_arg_positions: vec![0],
            },
            // Deserialization sinks (CWE-502)
            SinkPattern {
                cwes: vec![502],
                match_rule: MatchRule::FunctionName("loads".to_string()),
                dangerous_arg_positions: vec![0],
            },
            SinkPattern {
                cwes: vec![502],
                match_rule: MatchRule::FunctionName("unsafe_load".to_string()),
                dangerous_arg_positions: vec![0],
            },
            // Code injection (CWE-94)
            SinkPattern {
                cwes: vec![94],
                match_rule: MatchRule::FunctionName("eval".to_string()),
                dangerous_arg_positions: vec![0],
            },
            SinkPattern {
                cwes: vec![94],
                match_rule: MatchRule::FunctionName("exec".to_string()),
                dangerous_arg_positions: vec![0],
            },
            // ReDoS (CWE-1333)
            SinkPattern {
                cwes: vec![1333],
                match_rule: MatchRule::FunctionName("match".to_string()),
                dangerous_arg_positions: vec![0],
            },
            SinkPattern {
                cwes: vec![1333],
                match_rule: MatchRule::FunctionName("compile".to_string()),
                dangerous_arg_positions: vec![0],
            },
            // SSRF (CWE-918)
            SinkPattern {
                cwes: vec![918],
                match_rule: MatchRule::FunctionName("get".to_string()),
                dangerous_arg_positions: vec![0],
            },
            SinkPattern {
                cwes: vec![918],
                match_rule: MatchRule::FunctionName("post".to_string()),
                dangerous_arg_positions: vec![0],
            },
            SinkPattern {
                cwes: vec![918],
                match_rule: MatchRule::FunctionName("request".to_string()),
                dangerous_arg_positions: vec![0],
            },
            SinkPattern {
                cwes: vec![918],
                match_rule: MatchRule::FunctionName("urlopen".to_string()),
                dangerous_arg_positions: vec![0],
            },
            // ReDoS (CWE-1333) - additional patterns
            SinkPattern {
                cwes: vec![1333],
                match_rule: MatchRule::FunctionName("search".to_string()),
                dangerous_arg_positions: vec![0],
            },
            SinkPattern {
                cwes: vec![1333],
                match_rule: MatchRule::FunctionName("fullmatch".to_string()),
                dangerous_arg_positions: vec![0],
            },
            SinkPattern {
                cwes: vec![1333],
                match_rule: MatchRule::FunctionName("findall".to_string()),
                dangerous_arg_positions: vec![0],
            },
            SinkPattern {
                cwes: vec![1333],
                match_rule: MatchRule::FunctionName("sub".to_string()),
                dangerous_arg_positions: vec![0],
            },
            // XSS backend (CWE-79) - HTML building patterns
            SinkPattern {
                cwes: vec![79],
                match_rule: MatchRule::FunctionName("write".to_string()),
                dangerous_arg_positions: vec![0],
            },
            SinkPattern {
                cwes: vec![79],
                match_rule: MatchRule::FunctionName("send".to_string()),
                dangerous_arg_positions: vec![0],
            },
            SinkPattern {
                cwes: vec![79],
                match_rule: MatchRule::FunctionName("make_response".to_string()),
                dangerous_arg_positions: vec![0],
            },
            SinkPattern {
                cwes: vec![79],
                match_rule: MatchRule::FunctionName("Response".to_string()),
                dangerous_arg_positions: vec![0],
            },
            // Log injection (CWE-117)
            SinkPattern {
                cwes: vec![117],
                match_rule: MatchRule::FunctionName("info".to_string()),
                dangerous_arg_positions: vec![0],
            },
            SinkPattern {
                cwes: vec![117],
                match_rule: MatchRule::FunctionName("warning".to_string()),
                dangerous_arg_positions: vec![0],
            },
            SinkPattern {
                cwes: vec![117],
                match_rule: MatchRule::FunctionName("error".to_string()),
                dangerous_arg_positions: vec![0],
            },
            SinkPattern {
                cwes: vec![117],
                match_rule: MatchRule::FunctionName("debug".to_string()),
                dangerous_arg_positions: vec![0],
            },
            // Dynamic dispatch / obfuscation (CWE-78, 94)
            SinkPattern {
                cwes: vec![78, 94],
                match_rule: MatchRule::FunctionName("getattr".to_string()),
                dangerous_arg_positions: vec![1],
            },
            // Frontend XSS (CWE-79)
            SinkPattern {
                cwes: vec![79],
                match_rule: MatchRule::FunctionName("dangerouslySetInnerHTML".to_string()),
                dangerous_arg_positions: vec![0],
            },
            SinkPattern {
                cwes: vec![79],
                match_rule: MatchRule::FunctionName("document.write".to_string()),
                dangerous_arg_positions: vec![0],
            },

            // =====================================================================
            // COMPREHENSIVE FRAMEWORK MODELS (200+ sink patterns)
            // =====================================================================

            // --- Python: Django ---
            SinkPattern { cwes: vec![89], match_rule: MatchRule::FunctionName("raw".to_string()), dangerous_arg_positions: vec![0] },
            SinkPattern { cwes: vec![89], match_rule: MatchRule::FunctionName("extra".to_string()), dangerous_arg_positions: vec![0] },
            SinkPattern { cwes: vec![89], match_rule: MatchRule::FunctionName("cursor".to_string()), dangerous_arg_positions: vec![] },
            SinkPattern { cwes: vec![79], match_rule: MatchRule::FunctionName("mark_safe".to_string()), dangerous_arg_positions: vec![0] },
            SinkPattern { cwes: vec![79], match_rule: MatchRule::FunctionName("SafeString".to_string()), dangerous_arg_positions: vec![0] },
            SinkPattern { cwes: vec![79], match_rule: MatchRule::FunctionName("format_html".to_string()), dangerous_arg_positions: vec![0] },
            SinkPattern { cwes: vec![22], match_rule: MatchRule::FunctionName("FileResponse".to_string()), dangerous_arg_positions: vec![0] },
            SinkPattern { cwes: vec![78], match_rule: MatchRule::FunctionName("check_output".to_string()), dangerous_arg_positions: vec![0] },
            SinkPattern { cwes: vec![78], match_rule: MatchRule::FunctionName("check_call".to_string()), dangerous_arg_positions: vec![0] },
            SinkPattern { cwes: vec![78], match_rule: MatchRule::FunctionName("popen".to_string()), dangerous_arg_positions: vec![0] },
            SinkPattern { cwes: vec![502], match_rule: MatchRule::FunctionName("load".to_string()), dangerous_arg_positions: vec![0] },
            SinkPattern { cwes: vec![502], match_rule: MatchRule::FunctionName("unserialize".to_string()), dangerous_arg_positions: vec![0] },
            SinkPattern { cwes: vec![918], match_rule: MatchRule::FunctionName("put".to_string()), dangerous_arg_positions: vec![0] },
            SinkPattern { cwes: vec![918], match_rule: MatchRule::FunctionName("patch".to_string()), dangerous_arg_positions: vec![0] },
            SinkPattern { cwes: vec![918], match_rule: MatchRule::FunctionName("delete".to_string()), dangerous_arg_positions: vec![0] },
            SinkPattern { cwes: vec![918], match_rule: MatchRule::FunctionName("head".to_string()), dangerous_arg_positions: vec![0] },
            SinkPattern { cwes: vec![918], match_rule: MatchRule::FunctionName("options".to_string()), dangerous_arg_positions: vec![0] },
            SinkPattern { cwes: vec![918], match_rule: MatchRule::FunctionName("fetch".to_string()), dangerous_arg_positions: vec![0] },
            SinkPattern { cwes: vec![918], match_rule: MatchRule::FunctionName("urlretrieve".to_string()), dangerous_arg_positions: vec![0] },
            SinkPattern { cwes: vec![79], match_rule: MatchRule::FunctionName("render_template_string".to_string()), dangerous_arg_positions: vec![0] },
            SinkPattern { cwes: vec![94], match_rule: MatchRule::FunctionName("compile".to_string()), dangerous_arg_positions: vec![0] },
            SinkPattern { cwes: vec![78], match_rule: MatchRule::FunctionName("os.system".to_string()), dangerous_arg_positions: vec![0] },
            SinkPattern { cwes: vec![78], match_rule: MatchRule::FunctionName("os.popen".to_string()), dangerous_arg_positions: vec![0] },
            SinkPattern { cwes: vec![78], match_rule: MatchRule::FunctionName("os.execv".to_string()), dangerous_arg_positions: vec![0] },
            SinkPattern { cwes: vec![78], match_rule: MatchRule::FunctionName("os.execve".to_string()), dangerous_arg_positions: vec![0] },
            SinkPattern { cwes: vec![78], match_rule: MatchRule::FunctionName("os.spawnl".to_string()), dangerous_arg_positions: vec![0] },

            // --- Python: Flask ---
            SinkPattern { cwes: vec![79], match_rule: MatchRule::FunctionName("jsonify".to_string()), dangerous_arg_positions: vec![] },
            SinkPattern { cwes: vec![601], match_rule: MatchRule::FunctionName("redirect".to_string()), dangerous_arg_positions: vec![0] },
            SinkPattern { cwes: vec![22], match_rule: MatchRule::FunctionName("send_from_directory".to_string()), dangerous_arg_positions: vec![1] },

            // --- Python: FastAPI/Starlette ---
            SinkPattern { cwes: vec![79], match_rule: MatchRule::FunctionName("HTMLResponse".to_string()), dangerous_arg_positions: vec![0] },
            SinkPattern { cwes: vec![79], match_rule: MatchRule::FunctionName("PlainTextResponse".to_string()), dangerous_arg_positions: vec![0] },
            SinkPattern { cwes: vec![601], match_rule: MatchRule::FunctionName("RedirectResponse".to_string()), dangerous_arg_positions: vec![0] },

            // --- JavaScript/TypeScript: Express ---
            SinkPattern { cwes: vec![79], match_rule: MatchRule::FunctionName("render".to_string()), dangerous_arg_positions: vec![1] },
            SinkPattern { cwes: vec![601], match_rule: MatchRule::FunctionName("redirect".to_string()), dangerous_arg_positions: vec![0] },
            SinkPattern { cwes: vec![79], match_rule: MatchRule::FunctionName("sendFile".to_string()), dangerous_arg_positions: vec![0] },
            SinkPattern { cwes: vec![79], match_rule: MatchRule::FunctionName("html".to_string()), dangerous_arg_positions: vec![0] },
            SinkPattern { cwes: vec![79], match_rule: MatchRule::FunctionName("end".to_string()), dangerous_arg_positions: vec![0] },
            SinkPattern { cwes: vec![78], match_rule: MatchRule::FunctionName("execSync".to_string()), dangerous_arg_positions: vec![0] },
            SinkPattern { cwes: vec![78], match_rule: MatchRule::FunctionName("execFile".to_string()), dangerous_arg_positions: vec![0] },
            SinkPattern { cwes: vec![78], match_rule: MatchRule::FunctionName("spawn".to_string()), dangerous_arg_positions: vec![0] },
            SinkPattern { cwes: vec![78], match_rule: MatchRule::FunctionName("fork".to_string()), dangerous_arg_positions: vec![0] },
            SinkPattern { cwes: vec![89], match_rule: MatchRule::FunctionName("knex.raw".to_string()), dangerous_arg_positions: vec![0] },
            SinkPattern { cwes: vec![89], match_rule: MatchRule::FunctionName("sequelize.query".to_string()), dangerous_arg_positions: vec![0] },
            SinkPattern { cwes: vec![502], match_rule: MatchRule::FunctionName("JSON.parse".to_string()), dangerous_arg_positions: vec![0] },
            SinkPattern { cwes: vec![502], match_rule: MatchRule::FunctionName("deserialize".to_string()), dangerous_arg_positions: vec![0] },
            SinkPattern { cwes: vec![79], match_rule: MatchRule::FunctionName("insertAdjacentHTML".to_string()), dangerous_arg_positions: vec![1] },
            SinkPattern { cwes: vec![79], match_rule: MatchRule::FunctionName("document.writeln".to_string()), dangerous_arg_positions: vec![0] },

            // --- Java: Spring ---
            SinkPattern { cwes: vec![89], match_rule: MatchRule::FunctionName("nativeQuery".to_string()), dangerous_arg_positions: vec![0] },
            SinkPattern { cwes: vec![89], match_rule: MatchRule::FunctionName("createQuery".to_string()), dangerous_arg_positions: vec![0] },
            SinkPattern { cwes: vec![89], match_rule: MatchRule::FunctionName("createNativeQuery".to_string()), dangerous_arg_positions: vec![0] },
            SinkPattern { cwes: vec![89], match_rule: MatchRule::FunctionName("jdbcTemplate.query".to_string()), dangerous_arg_positions: vec![0] },
            SinkPattern { cwes: vec![89], match_rule: MatchRule::FunctionName("jdbcTemplate.update".to_string()), dangerous_arg_positions: vec![0] },
            SinkPattern { cwes: vec![78], match_rule: MatchRule::FunctionName("Runtime.exec".to_string()), dangerous_arg_positions: vec![0] },
            SinkPattern { cwes: vec![78], match_rule: MatchRule::FunctionName("ProcessBuilder".to_string()), dangerous_arg_positions: vec![0] },
            SinkPattern { cwes: vec![502], match_rule: MatchRule::FunctionName("readObject".to_string()), dangerous_arg_positions: vec![] },
            SinkPattern { cwes: vec![502], match_rule: MatchRule::FunctionName("readUnshared".to_string()), dangerous_arg_positions: vec![] },
            SinkPattern { cwes: vec![502], match_rule: MatchRule::FunctionName("XMLDecoder".to_string()), dangerous_arg_positions: vec![0] },
            SinkPattern { cwes: vec![90], match_rule: MatchRule::FunctionName("search".to_string()), dangerous_arg_positions: vec![0] },
            SinkPattern { cwes: vec![611], match_rule: MatchRule::FunctionName("parse".to_string()), dangerous_arg_positions: vec![0] },
            SinkPattern { cwes: vec![611], match_rule: MatchRule::FunctionName("newSAXParser".to_string()), dangerous_arg_positions: vec![] },

            // --- Ruby: Rails ---
            SinkPattern { cwes: vec![89], match_rule: MatchRule::FunctionName("find_by_sql".to_string()), dangerous_arg_positions: vec![0] },
            SinkPattern { cwes: vec![89], match_rule: MatchRule::FunctionName("where".to_string()), dangerous_arg_positions: vec![0] },
            SinkPattern { cwes: vec![89], match_rule: MatchRule::FunctionName("order".to_string()), dangerous_arg_positions: vec![0] },
            SinkPattern { cwes: vec![89], match_rule: MatchRule::FunctionName("pluck".to_string()), dangerous_arg_positions: vec![0] },
            SinkPattern { cwes: vec![89], match_rule: MatchRule::FunctionName("select".to_string()), dangerous_arg_positions: vec![0] },
            SinkPattern { cwes: vec![89], match_rule: MatchRule::FunctionName("having".to_string()), dangerous_arg_positions: vec![0] },
            SinkPattern { cwes: vec![89], match_rule: MatchRule::FunctionName("group".to_string()), dangerous_arg_positions: vec![0] },
            SinkPattern { cwes: vec![89], match_rule: MatchRule::FunctionName("joins".to_string()), dangerous_arg_positions: vec![0] },
            SinkPattern { cwes: vec![89], match_rule: MatchRule::FunctionName("connection.execute".to_string()), dangerous_arg_positions: vec![0] },
            SinkPattern { cwes: vec![79], match_rule: MatchRule::FunctionName("raw".to_string()), dangerous_arg_positions: vec![0] },
            SinkPattern { cwes: vec![79], match_rule: MatchRule::FunctionName("html_safe".to_string()), dangerous_arg_positions: vec![] },
            SinkPattern { cwes: vec![78], match_rule: MatchRule::FunctionName("system".to_string()), dangerous_arg_positions: vec![0] },
            SinkPattern { cwes: vec![78], match_rule: MatchRule::FunctionName("backtick".to_string()), dangerous_arg_positions: vec![0] },
            SinkPattern { cwes: vec![502], match_rule: MatchRule::FunctionName("Marshal.load".to_string()), dangerous_arg_positions: vec![0] },
            SinkPattern { cwes: vec![502], match_rule: MatchRule::FunctionName("YAML.load".to_string()), dangerous_arg_positions: vec![0] },

            // --- Go ---
            SinkPattern { cwes: vec![89], match_rule: MatchRule::FunctionName("Query".to_string()), dangerous_arg_positions: vec![0] },
            SinkPattern { cwes: vec![89], match_rule: MatchRule::FunctionName("Exec".to_string()), dangerous_arg_positions: vec![0] },
            SinkPattern { cwes: vec![89], match_rule: MatchRule::FunctionName("QueryRow".to_string()), dangerous_arg_positions: vec![0] },
            SinkPattern { cwes: vec![78], match_rule: MatchRule::FunctionName("Command".to_string()), dangerous_arg_positions: vec![0] },
            SinkPattern { cwes: vec![78], match_rule: MatchRule::FunctionName("CommandContext".to_string()), dangerous_arg_positions: vec![0] },
            SinkPattern { cwes: vec![79], match_rule: MatchRule::FunctionName("template.HTML".to_string()), dangerous_arg_positions: vec![0] },
            SinkPattern { cwes: vec![22], match_rule: MatchRule::FunctionName("http.ServeFile".to_string()), dangerous_arg_positions: vec![2] },
            SinkPattern { cwes: vec![22], match_rule: MatchRule::FunctionName("filepath.Join".to_string()), dangerous_arg_positions: vec![1] },

            // --- PHP ---
            SinkPattern { cwes: vec![89], match_rule: MatchRule::FunctionName("mysql_query".to_string()), dangerous_arg_positions: vec![0] },
            SinkPattern { cwes: vec![89], match_rule: MatchRule::FunctionName("mysqli_query".to_string()), dangerous_arg_positions: vec![1] },
            SinkPattern { cwes: vec![89], match_rule: MatchRule::FunctionName("pg_query".to_string()), dangerous_arg_positions: vec![1] },
            SinkPattern { cwes: vec![78], match_rule: MatchRule::FunctionName("shell_exec".to_string()), dangerous_arg_positions: vec![0] },
            SinkPattern { cwes: vec![78], match_rule: MatchRule::FunctionName("passthru".to_string()), dangerous_arg_positions: vec![0] },
            SinkPattern { cwes: vec![78], match_rule: MatchRule::FunctionName("proc_open".to_string()), dangerous_arg_positions: vec![0] },
            SinkPattern { cwes: vec![78], match_rule: MatchRule::FunctionName("pcntl_exec".to_string()), dangerous_arg_positions: vec![0] },
            SinkPattern { cwes: vec![79], match_rule: MatchRule::FunctionName("echo".to_string()), dangerous_arg_positions: vec![0] },
            SinkPattern { cwes: vec![79], match_rule: MatchRule::FunctionName("print".to_string()), dangerous_arg_positions: vec![0] },
            SinkPattern { cwes: vec![22], match_rule: MatchRule::FunctionName("include".to_string()), dangerous_arg_positions: vec![0] },
            SinkPattern { cwes: vec![22], match_rule: MatchRule::FunctionName("require".to_string()), dangerous_arg_positions: vec![0] },
            SinkPattern { cwes: vec![22], match_rule: MatchRule::FunctionName("file_get_contents".to_string()), dangerous_arg_positions: vec![0] },
            SinkPattern { cwes: vec![22], match_rule: MatchRule::FunctionName("readfile".to_string()), dangerous_arg_positions: vec![0] },
            SinkPattern { cwes: vec![502], match_rule: MatchRule::FunctionName("unserialize".to_string()), dangerous_arg_positions: vec![0] },

            // --- C/C++ ---
            SinkPattern { cwes: vec![78], match_rule: MatchRule::FunctionName("execl".to_string()), dangerous_arg_positions: vec![0] },
            SinkPattern { cwes: vec![78], match_rule: MatchRule::FunctionName("execle".to_string()), dangerous_arg_positions: vec![0] },
            SinkPattern { cwes: vec![78], match_rule: MatchRule::FunctionName("execv".to_string()), dangerous_arg_positions: vec![0] },
            SinkPattern { cwes: vec![78], match_rule: MatchRule::FunctionName("execve".to_string()), dangerous_arg_positions: vec![0] },
            SinkPattern { cwes: vec![120], match_rule: MatchRule::FunctionName("strcpy".to_string()), dangerous_arg_positions: vec![1] },
            SinkPattern { cwes: vec![120], match_rule: MatchRule::FunctionName("strcat".to_string()), dangerous_arg_positions: vec![1] },
            SinkPattern { cwes: vec![120], match_rule: MatchRule::FunctionName("sprintf".to_string()), dangerous_arg_positions: vec![1] },
            SinkPattern { cwes: vec![120], match_rule: MatchRule::FunctionName("gets".to_string()), dangerous_arg_positions: vec![0] },
            SinkPattern { cwes: vec![134], match_rule: MatchRule::FunctionName("printf".to_string()), dangerous_arg_positions: vec![0] },
            SinkPattern { cwes: vec![134], match_rule: MatchRule::FunctionName("fprintf".to_string()), dangerous_arg_positions: vec![1] },

            // --- Rust ---
            SinkPattern { cwes: vec![78], match_rule: MatchRule::FunctionName("Command::new".to_string()), dangerous_arg_positions: vec![0] },
            SinkPattern { cwes: vec![89], match_rule: MatchRule::FunctionName("sql_query".to_string()), dangerous_arg_positions: vec![0] },

            // --- .NET / C# ---
            SinkPattern { cwes: vec![89], match_rule: MatchRule::FunctionName("SqlCommand".to_string()), dangerous_arg_positions: vec![0] },
            SinkPattern { cwes: vec![89], match_rule: MatchRule::FunctionName("ExecuteReader".to_string()), dangerous_arg_positions: vec![] },
            SinkPattern { cwes: vec![89], match_rule: MatchRule::FunctionName("ExecuteNonQuery".to_string()), dangerous_arg_positions: vec![] },
            SinkPattern { cwes: vec![89], match_rule: MatchRule::FunctionName("ExecuteScalar".to_string()), dangerous_arg_positions: vec![] },
            SinkPattern { cwes: vec![89], match_rule: MatchRule::FunctionName("FromSqlRaw".to_string()), dangerous_arg_positions: vec![0] },
            SinkPattern { cwes: vec![78], match_rule: MatchRule::FunctionName("Process.Start".to_string()), dangerous_arg_positions: vec![0] },
            SinkPattern { cwes: vec![502], match_rule: MatchRule::FunctionName("BinaryFormatter.Deserialize".to_string()), dangerous_arg_positions: vec![0] },
            SinkPattern { cwes: vec![502], match_rule: MatchRule::FunctionName("JsonConvert.DeserializeObject".to_string()), dangerous_arg_positions: vec![0] },
        ],
        sanitizers: vec![
            SanitizerPattern {
                sanitizes_cwes: vec![89],
                match_rule: MatchRule::FunctionName("parameterize".to_string()),
            },
            SanitizerPattern {
                sanitizes_cwes: vec![79],
                match_rule: MatchRule::FunctionName("escape".to_string()),
            },
            SanitizerPattern {
                sanitizes_cwes: vec![79],
                match_rule: MatchRule::FunctionName("encode".to_string()),
            },
            SanitizerPattern {
                sanitizes_cwes: vec![89, 79],
                match_rule: MatchRule::FunctionName("validate".to_string()),
            },
            SanitizerPattern {
                sanitizes_cwes: vec![89, 79],
                match_rule: MatchRule::FunctionName("clean".to_string()),
            },
            SanitizerPattern {
                sanitizes_cwes: vec![89, 79],
                match_rule: MatchRule::FunctionName("sanitize".to_string()),
            },
            SanitizerPattern {
                sanitizes_cwes: vec![79],
                match_rule: MatchRule::FunctionName("bleach.clean".to_string()),
            },
            SanitizerPattern {
                sanitizes_cwes: vec![79],
                match_rule: MatchRule::FunctionName("markupsafe.escape".to_string()),
            },
            // Framework sanitizers
            SanitizerPattern { sanitizes_cwes: vec![79], match_rule: MatchRule::FunctionName("html.escape".to_string()) },
            SanitizerPattern { sanitizes_cwes: vec![79], match_rule: MatchRule::FunctionName("cgi.escape".to_string()) },
            SanitizerPattern { sanitizes_cwes: vec![79], match_rule: MatchRule::FunctionName("DOMPurify.sanitize".to_string()) },
            SanitizerPattern { sanitizes_cwes: vec![79], match_rule: MatchRule::FunctionName("xss".to_string()) },
            SanitizerPattern { sanitizes_cwes: vec![79], match_rule: MatchRule::FunctionName("sanitize_html".to_string()) },
            SanitizerPattern { sanitizes_cwes: vec![79], match_rule: MatchRule::FunctionName("strip_tags".to_string()) },
            SanitizerPattern { sanitizes_cwes: vec![79], match_rule: MatchRule::FunctionName("encodeURIComponent".to_string()) },
            SanitizerPattern { sanitizes_cwes: vec![79], match_rule: MatchRule::FunctionName("htmlspecialchars".to_string()) },
            SanitizerPattern { sanitizes_cwes: vec![79], match_rule: MatchRule::FunctionName("htmlentities".to_string()) },
            SanitizerPattern { sanitizes_cwes: vec![89], match_rule: MatchRule::FunctionName("mysql_real_escape_string".to_string()) },
            SanitizerPattern { sanitizes_cwes: vec![89], match_rule: MatchRule::FunctionName("pg_escape_string".to_string()) },
            SanitizerPattern { sanitizes_cwes: vec![89], match_rule: MatchRule::FunctionName("addslashes".to_string()) },
            SanitizerPattern { sanitizes_cwes: vec![89], match_rule: MatchRule::FunctionName("quote".to_string()) },
            SanitizerPattern { sanitizes_cwes: vec![78], match_rule: MatchRule::FunctionName("shlex.quote".to_string()) },
            SanitizerPattern { sanitizes_cwes: vec![78], match_rule: MatchRule::FunctionName("shlex.split".to_string()) },
            SanitizerPattern { sanitizes_cwes: vec![78], match_rule: MatchRule::FunctionName("escapeshellarg".to_string()) },
            SanitizerPattern { sanitizes_cwes: vec![78], match_rule: MatchRule::FunctionName("escapeshellcmd".to_string()) },
            SanitizerPattern { sanitizes_cwes: vec![22], match_rule: MatchRule::FunctionName("os.path.basename".to_string()) },
            SanitizerPattern { sanitizes_cwes: vec![22], match_rule: MatchRule::FunctionName("os.path.realpath".to_string()) },
            SanitizerPattern { sanitizes_cwes: vec![22], match_rule: MatchRule::FunctionName("path.normalize".to_string()) },
            SanitizerPattern { sanitizes_cwes: vec![22], match_rule: MatchRule::FunctionName("path.resolve".to_string()) },
            SanitizerPattern { sanitizes_cwes: vec![22], match_rule: MatchRule::FunctionName("secure_filename".to_string()) },
            SanitizerPattern { sanitizes_cwes: vec![89, 78, 79, 22], match_rule: MatchRule::FunctionName("int".to_string()) },
            SanitizerPattern { sanitizes_cwes: vec![89, 78, 79, 22], match_rule: MatchRule::FunctionName("parseInt".to_string()) },
            SanitizerPattern { sanitizes_cwes: vec![89, 78, 79, 22], match_rule: MatchRule::FunctionName("Integer.parseInt".to_string()) },
            SanitizerPattern { sanitizes_cwes: vec![89, 78, 79, 22], match_rule: MatchRule::FunctionName("float".to_string()) },
            SanitizerPattern { sanitizes_cwes: vec![89, 78, 79, 22], match_rule: MatchRule::FunctionName("parseFloat".to_string()) },
            SanitizerPattern { sanitizes_cwes: vec![89, 78, 79, 22], match_rule: MatchRule::FunctionName("bool".to_string()) },
            SanitizerPattern { sanitizes_cwes: vec![1333], match_rule: MatchRule::FunctionName("re.escape".to_string()) },
        ],
        propagators: vec![],
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn taint_basic_flow() {
        let config = default_web_config();
        // Safe code: request flows to return but no sink (execute/system/etc.)
        let source_safe = r#"
def handler(request):
    name = request.body
    return name
"#;
        let flows_safe = analyze_function(source_safe, Language::Python, &config);
        assert!(flows_safe.is_empty(),
            "no sink in safe code, so no flows expected: {:?}", flows_safe);

        // Vulnerable code: request → execute (SQLi CWE-89)
        let source_vuln = r#"
def handler(request):
    execute(request)
"#;
        let flows_vuln = analyze_function(source_vuln, Language::Python, &config);
        assert!(!flows_vuln.is_empty(),
            "request → execute should produce at least one flow: {:?}", flows_vuln);
        let sqli_flow = flows_vuln.iter().find(|f| f.cwes.contains(&89))
            .expect("should have CWE-89 SQL injection flow");
        assert!(sqli_flow.source.var.to_lowercase().contains("request") ||
                sqli_flow.source.description.contains("request"),
            "source should be request");
        assert!(sqli_flow.sink.description.contains("execute") ||
                sqli_flow.sink.var.contains("execute"),
            "sink should be execute");
    }

    #[test]
    fn taint_config_defaults() {
        let config = default_web_config();
        assert!(config.sources.len() >= 6, "should have sources for req/request/input/body/query/params");
        assert!(config.sinks.len() >= 4, "should have sinks for execute/system/innerHTML/open");
        assert!(config.sanitizers.len() >= 2, "should have sanitizers for parameterize/escape");

        let source_names: Vec<_> = config.sources.iter().filter_map(|s| match &s.match_rule {
            MatchRule::ParamName(n) => Some(n.as_str()),
            _ => None,
        }).collect();
        assert!(source_names.contains(&"request"), "should track 'request' as source");
        assert!(source_names.contains(&"input"), "should track 'input' as source");

        let sink_names: Vec<_> = config.sinks.iter().filter_map(|s| match &s.match_rule {
            MatchRule::FunctionName(n) => Some(n.as_str()),
            _ => None,
        }).collect();
        assert!(sink_names.contains(&"execute"), "should track 'execute' as sink");
        assert!(sink_names.contains(&"system"), "should track 'system' as sink");
    }

    #[test]
    fn taint_flow_struct() {
        let flow = TaintFlow {
            source: TaintFlowPoint {
                var: "req".to_string(),
                block_id: 0,
                span: (0, 10),
                description: "user input".to_string(),
            },
            sink: TaintFlowPoint {
                var: "exec".to_string(),
                block_id: 3,
                span: (50, 60),
                description: "command execution".to_string(),
            },
            path: vec![],
            sanitized: false,
            cwes: vec![78],
        };
        assert_eq!(flow.cwes, vec![78]);
        assert!(!flow.sanitized);
    }

    #[test]
    fn field_sensitive_taint_fact() {
        let var = SsaVar { name: "user".to_string(), version: 0 };
        let mut fact = TaintFact {
            var: var.clone(),
            labels: HashSet::new(),
            field_taints: HashMap::new(),
        };

        let label = TaintLabel {
            kind: TaintKind::UserInput,
            source_span: (0, 10),
            cwe: Some(89),
        };
        fact.field_taints.entry("password".to_string())
            .or_default()
            .insert(label);

        assert!(fact.field_taints.contains_key("password"));
        assert!(!fact.field_taints.contains_key("name"));
    }

    #[test]
    fn taint_sqli_source_to_sink() {
        let config = default_web_config();
        let source = r#"
def handler(request):
    user_input = request
    execute(user_input)
"#;
        let flows = analyze_function(source, Language::Python, &config);
        let sqli_flows: Vec<_> = flows.iter()
            .filter(|f| f.cwes.contains(&89))
            .collect();
        assert!(!sqli_flows.is_empty(),
            "should detect SQL injection: request → execute. Flows: {:?}", flows);
        assert!(!sqli_flows[0].sanitized);
    }

    #[test]
    fn taint_command_injection() {
        let config = default_web_config();
        let source = r#"
def run(input):
    system(input)
"#;
        let flows = analyze_function(source, Language::Python, &config);
        let cmd_flows: Vec<_> = flows.iter()
            .filter(|f| f.cwes.contains(&78))
            .collect();
        assert!(!cmd_flows.is_empty(),
            "should detect command injection: input → system. Flows: {:?}", flows);
    }

    #[test]
    fn taint_sanitizer_removes_flow() {
        let config = default_web_config();
        let source = r#"
def handler(request):
    safe = parameterize(request)
    execute(safe)
"#;
        let flows = analyze_function(source, Language::Python, &config);
        let unsanitized_sqli: Vec<_> = flows.iter()
            .filter(|f| f.cwes.contains(&89) && !f.sanitized)
            .collect();
        assert!(unsanitized_sqli.is_empty(),
            "parameterize should remove CWE-89 taint. Unsanitized flows: {:?}", unsanitized_sqli);
    }

    #[test]
    fn taint_safe_code_no_flows() {
        let config = default_web_config();
        let source = r#"
def add(a, b):
    return a + b
"#;
        let flows = analyze_function(source, Language::Python, &config);
        assert!(flows.is_empty(),
            "pure function should have no taint flows: {:?}", flows);
    }

    #[test]
    fn taint_xss_detection() {
        let config = default_web_config();
        let source = r#"
def render(request):
    data = request
    innerHTML(data)
"#;
        let flows = analyze_function(source, Language::Python, &config);
        let xss_flows: Vec<_> = flows.iter()
            .filter(|f| f.cwes.contains(&79))
            .collect();
        assert!(!xss_flows.is_empty(),
            "should detect XSS: request → innerHTML. Flows: {:?}", flows);
    }

    #[test]
    fn taint_path_traversal_detection() {
        let config = default_web_config();
        let source = r#"
def read_file(input):
    open(input)
"#;
        let flows = analyze_function(source, Language::Python, &config);
        let traversal_flows: Vec<_> = flows.iter()
            .filter(|f| f.cwes.contains(&22))
            .collect();
        assert!(!traversal_flows.is_empty(),
            "should detect path traversal: input → open. Flows: {:?}", flows);
    }

    // =========================================================================
    // Inter-procedural taint tests
    // =========================================================================

    #[test]
    fn interproc_taint_crosses_function_boundary() {
        let config = default_web_config();
        let process_db = r#"
def process_db(data):
    execute(data)
"#;
        let handler = r#"
def handler(request):
    process_db(request)
"#;
        let flows = analyze_interproc(
            &[("process_db", process_db), ("handler", handler)],
            Language::Python,
            &config,
        );
        let sqli_flows: Vec<_> = flows.iter()
            .filter(|f| f.cwes.contains(&89))
            .collect();
        assert!(!sqli_flows.is_empty(),
            "inter-proc should detect SQLi: handler.request → process_db.execute. Flows: {:?}", flows);
    }

    #[test]
    fn interproc_sanitizer_in_callee_blocks_flow() {
        let config = default_web_config();
        let safe_query = r#"
def safe_query(data):
    clean = parameterize(data)
    execute(clean)
"#;
        let handler = r#"
def handler(request):
    safe_query(request)
"#;
        let flows = analyze_interproc(
            &[("safe_query", safe_query), ("handler", handler)],
            Language::Python,
            &config,
        );
        let unsanitized: Vec<_> = flows.iter()
            .filter(|f| f.cwes.contains(&89) && !f.sanitized)
            .collect();
        assert!(unsanitized.is_empty(),
            "callee sanitizer should block inter-proc SQLi flow. Unsanitized: {:?}", unsanitized);
    }

    // =========================================================================
    // Path-sensitive taint tests
    // =========================================================================

    #[test]
    fn path_sensitive_unguarded_still_detected() {
        let config = default_web_config();
        let source = r#"
def handler(request):
    execute(request)
"#;
        let flows = analyze_function(source, Language::Python, &config);
        assert!(!flows.is_empty(),
            "unguarded sink should still be detected: {:?}", flows);
    }

    #[test]
    fn taint_typed_params_method_call_sink() {
        let config = default_web_config();
        let source = "def search_users(query: str, session: SessionDep) -> Any:\n    sql = \"SELECT * FROM user WHERE name LIKE '%\" + query + \"%'\"\n    result = session.execute(text(sql))\n    return result.fetchall()\n";
        let flows = analyze_function(source, Language::Python, &config);
        assert!(flows.iter().any(|f| f.cwes.contains(&89)),
            "typed Python params + method call sink: should detect CWE-89");
    }

    // =========================================================================
    // Integration test suite: known vulnerability patterns
    // =========================================================================

    #[test]
    fn vuln_suite_sqli_string_concat() {
        let config = default_web_config();
        let source = r#"
def search(query):
    sql = query
    execute(sql)
"#;
        let flows = analyze_function(source, Language::Python, &config);
        assert!(flows.iter().any(|f| f.cwes.contains(&89)),
            "CWE-89 SQLi via string concat: {:?}", flows);
    }

    #[test]
    fn vuln_suite_command_injection_subprocess() {
        let config = default_web_config();
        let source = r#"
def run_tool(input):
    cmd = input
    system(cmd)
"#;
        let flows = analyze_function(source, Language::Python, &config);
        assert!(flows.iter().any(|f| f.cwes.contains(&78)),
            "CWE-78 command injection: {:?}", flows);
    }

    #[test]
    fn vuln_suite_xss_reflected() {
        let config = default_web_config();
        let source = r#"
def page(request):
    name = request
    innerHTML(name)
"#;
        let flows = analyze_function(source, Language::Python, &config);
        assert!(flows.iter().any(|f| f.cwes.contains(&79)),
            "CWE-79 reflected XSS: {:?}", flows);
    }

    #[test]
    fn vuln_suite_path_traversal_user_input() {
        let config = default_web_config();
        let source = r#"
def download(input):
    path = input
    open(path)
"#;
        let flows = analyze_function(source, Language::Python, &config);
        assert!(flows.iter().any(|f| f.cwes.contains(&22)),
            "CWE-22 path traversal: {:?}", flows);
    }

    #[test]
    fn vuln_suite_safe_parameterized_query() {
        let config = default_web_config();
        let source = r#"
def search(request):
    safe = parameterize(request)
    execute(safe)
"#;
        let flows = analyze_function(source, Language::Python, &config);
        let unsanitized: Vec<_> = flows.iter()
            .filter(|f| f.cwes.contains(&89) && !f.sanitized)
            .collect();
        assert!(unsanitized.is_empty(),
            "parameterized query should not produce SQLi: {:?}", unsanitized);
    }

    #[test]
    fn vuln_suite_safe_html_escape() {
        let config = default_web_config();
        let source = r#"
def render(request):
    safe = escape(request)
    innerHTML(safe)
"#;
        let flows = analyze_function(source, Language::Python, &config);
        let unsanitized_xss: Vec<_> = flows.iter()
            .filter(|f| f.cwes.contains(&79) && !f.sanitized)
            .collect();
        assert!(unsanitized_xss.is_empty(),
            "escaped HTML should not produce XSS: {:?}", unsanitized_xss);
    }

    #[test]
    fn vuln_suite_clean_function_no_flows() {
        let config = default_web_config();
        let source = r#"
def add(a, b):
    result = a
    return result
"#;
        let flows = analyze_function(source, Language::Python, &config);
        assert!(flows.is_empty(),
            "pure arithmetic function should have zero taint flows: {:?}", flows);
    }

    #[test]
    fn vuln_suite_multi_hop_taint() {
        let config = default_web_config();
        let source = r#"
def handler(request):
    a = request
    b = a
    c = b
    execute(c)
"#;
        let flows = analyze_function(source, Language::Python, &config);
        assert!(flows.iter().any(|f| f.cwes.contains(&89)),
            "multi-hop taint (request → a → b → c → execute) should be detected: {:?}", flows);
    }

    // =========================================================================
    // OWASP Benchmark / NIST Juliet-style Vulnerability Benchmark Suite
    // =========================================================================

    fn config() -> TaintConfig {
        benchmark_taint_config()
    }

    // --- CWE-78: OS Command Injection ---

    #[test]
    fn benchmark_cwe078_direct_taint_to_system() {
        let source = r#"
def run_cmd(input):
    system(input)
"#;
        let flows = analyze_function(source, Language::Python, &config());
        assert!(!flows.is_empty(), "CWE-78: direct taint to system() must be detected. Flows: {:?}", flows);
        assert!(flows.iter().any(|f| f.cwes.contains(&78)), "CWE-78");
    }

    #[test]
    fn benchmark_cwe078_params_to_system() {
        let source = r#"
def run_cmd(params):
    system(params)
"#;
        let flows = analyze_function(source, Language::Python, &config());
        assert!(!flows.is_empty(), "CWE-78: params → system must be detected. Flows: {:?}", flows);
        assert!(flows.iter().any(|f| f.cwes.contains(&78)), "CWE-78");
    }

    #[test]
    fn benchmark_cwe078_safe_constant_no_flow() {
        let source = r#"
def run_safe():
    cmd = "ls -la"
    system(cmd)
"#;
        let flows = analyze_function(source, Language::Python, &config());
        assert!(flows.is_empty(), "CWE-78: constant in sink must NOT be flagged. Flows: {:?}", flows);
    }

    // --- CWE-79: XSS ---

    #[test]
    fn benchmark_cwe079_reflected_xss() {
        let source = r#"
def page(request):
    name = request
    innerHTML(name)
"#;
        let flows = analyze_function(source, Language::Python, &config());
        assert!(!flows.is_empty(), "CWE-79: reflected XSS must be detected. Flows: {:?}", flows);
        assert!(flows.iter().any(|f| f.cwes.contains(&79)), "CWE-79");
    }

    #[test]
    fn benchmark_cwe079_stored_pattern() {
        let source = r#"
def render(body):
    content = body
    innerHTML(content)
"#;
        let flows = analyze_function(source, Language::Python, &config());
        assert!(!flows.is_empty(), "CWE-79: stored XSS pattern must be detected. Flows: {:?}", flows);
        assert!(flows.iter().any(|f| f.cwes.contains(&79)), "CWE-79");
    }

    #[test]
    fn benchmark_cwe079_safe_escape() {
        let source = r#"
def render(request):
    safe = escape(request)
    innerHTML(safe)
"#;
        let flows = analyze_function(source, Language::Python, &config());
        let unsanitized: Vec<_> = flows.iter().filter(|f| f.cwes.contains(&79) && !f.sanitized).collect();
        assert!(unsanitized.is_empty(), "CWE-79: escape() must sanitize. Unsanitized: {:?}", unsanitized);
    }

    #[test]
    fn benchmark_cwe079_constant_no_flow() {
        let source = r#"
def render():
    html = "Hello World"
    innerHTML(html)
"#;
        let flows = analyze_function(source, Language::Python, &config());
        assert!(flows.is_empty(), "CWE-79: constant must NOT be flagged. Flows: {:?}", flows);
    }

    // --- CWE-89: SQL Injection ---

    #[test]
    fn benchmark_cwe089_string_concat() {
        let source = r#"
def search(query):
    sql = query
    execute(sql)
"#;
        let flows = analyze_function(source, Language::Python, &config());
        assert!(!flows.is_empty(), "CWE-89: string concat SQLi must be detected. Flows: {:?}", flows);
        assert!(flows.iter().any(|f| f.cwes.contains(&89)), "CWE-89");
    }

    #[test]
    fn benchmark_cwe089_format_string() {
        let source = r#"
def search(query):
    sql = "SELECT * FROM users WHERE id = %s" % query
    execute(sql)
"#;
        let flows = analyze_function(source, Language::Python, &config());
        assert!(!flows.is_empty(), "CWE-89: format string SQLi must be detected. Flows: {:?}", flows);
        assert!(flows.iter().any(|f| f.cwes.contains(&89)), "CWE-89");
    }

    #[test]
    fn benchmark_cwe089_fstring() {
        let source = r#"
def search(query):
    sql = f"SELECT * FROM users WHERE id = {query}"
    execute(sql)
"#;
        let flows = analyze_function(source, Language::Python, &config());
        assert!(!flows.is_empty(), "CWE-89: f-string SQLi must be detected. Flows: {:?}", flows);
        assert!(flows.iter().any(|f| f.cwes.contains(&89)), "CWE-89");
    }

    #[test]
    fn benchmark_cwe089_parameterize_safe() {
        let source = r#"
def search(request):
    safe = parameterize(request)
    execute(safe)
"#;
        let flows = analyze_function(source, Language::Python, &config());
        let unsanitized: Vec<_> = flows.iter().filter(|f| f.cwes.contains(&89) && !f.sanitized).collect();
        assert!(unsanitized.is_empty(), "CWE-89: parameterize must sanitize. Unsanitized: {:?}", unsanitized);
    }

    #[test]
    fn benchmark_cwe089_constant_no_flow() {
        let source = r#"
def search():
    sql = "SELECT 1"
    execute(sql)
"#;
        let flows = analyze_function(source, Language::Python, &config());
        assert!(flows.is_empty(), "CWE-89: constant query must NOT be flagged. Flows: {:?}", flows);
    }

    // --- CWE-22: Path Traversal ---

    #[test]
    fn benchmark_cwe022_direct_user_input() {
        let source = r#"
def read_file(input):
    open(input)
"#;
        let flows = analyze_function(source, Language::Python, &config());
        assert!(!flows.is_empty(), "CWE-22: direct path traversal must be detected. Flows: {:?}", flows);
        assert!(flows.iter().any(|f| f.cwes.contains(&22)), "CWE-22");
    }

    #[test]
    fn benchmark_cwe022_path_concat() {
        let source = r#"
def read_file(input):
    path = "/var/data/" + input
    open(path)
"#;
        let flows = analyze_function(source, Language::Python, &config());
        assert!(!flows.is_empty(), "CWE-22: path concat must be detected. Flows: {:?}", flows);
        assert!(flows.iter().any(|f| f.cwes.contains(&22)), "CWE-22");
    }

    #[test]
    fn benchmark_cwe022_safe_constant_path() {
        let source = r#"
def read_file():
    path = "/var/data/safe.txt"
    open(path)
"#;
        let flows = analyze_function(source, Language::Python, &config());
        assert!(flows.is_empty(), "CWE-22: constant path must NOT be flagged. Flows: {:?}", flows);
    }

    // --- CWE-502: Deserialization ---

    #[test]
    fn benchmark_cwe502_pickle_loads() {
        let source = r#"
def load_data(data):
    pickle.loads(data)
"#;
        let flows = analyze_function(source, Language::Python, &config());
        assert!(!flows.is_empty(), "CWE-502: pickle.loads must be detected. Flows: {:?}", flows);
        assert!(flows.iter().any(|f| f.cwes.contains(&502)), "CWE-502");
    }

    #[test]
    fn benchmark_cwe502_yaml_unsafe_load() {
        let source = r#"
def load_config(payload):
    yaml.unsafe_load(payload)
"#;
        let flows = analyze_function(source, Language::Python, &config());
        assert!(!flows.is_empty(), "CWE-502: yaml.unsafe_load must be detected. Flows: {:?}", flows);
        assert!(flows.iter().any(|f| f.cwes.contains(&502)), "CWE-502");
    }

    #[test]
    fn benchmark_cwe502_eval_user_input() {
        let source = r#"
def run_expr(input):
    eval(input)
"#;
        let flows = analyze_function(source, Language::Python, &config());
        assert!(!flows.is_empty(), "CWE-502: eval(input) must be detected. Flows: {:?}", flows);
        assert!(flows.iter().any(|f| f.cwes.contains(&502)), "CWE-502");
    }

    #[test]
    fn benchmark_cwe502_safe_json_no_flow() {
        let source = r#"
def load_json():
    data = '{"a": 1}'
    obj = json.loads(data)
    return obj
"#;
        let flows = analyze_function(source, Language::Python, &config());
        assert!(flows.is_empty(), "CWE-502: json.loads with constant must NOT be flagged. Flows: {:?}", flows);
    }

    // --- CWE-798: Hardcoded credentials ---

    #[test]
    fn benchmark_cwe798_credentials_to_connect() {
        let source = r#"
def connect_db(credentials):
    connect(credentials)
"#;
        let flows = analyze_function(source, Language::Python, &config());
        assert!(!flows.is_empty(), "CWE-798: credentials → connect must be detected. Flows: {:?}", flows);
        assert!(flows.iter().any(|f| f.cwes.contains(&798)), "CWE-798");
    }

    #[test]
    fn benchmark_cwe798_password_to_connect() {
        let source = r#"
def connect_db(password):
    connect(password)
"#;
        let flows = analyze_function(source, Language::Python, &config());
        assert!(!flows.is_empty(), "CWE-798: password → connect must be detected. Flows: {:?}", flows);
        assert!(flows.iter().any(|f| f.cwes.contains(&798)), "CWE-798");
    }

    #[test]
    fn benchmark_cwe798_safe_constant_no_flow() {
        let source = r#"
def connect_db():
    url = "postgres://localhost/db"
    connect(url)
"#;
        let flows = analyze_function(source, Language::Python, &config());
        assert!(flows.is_empty(), "CWE-798: constant connect must NOT be flagged. Flows: {:?}", flows);
    }

    // --- True Positive: Multi-hop taint ---

    #[test]
    fn benchmark_tp_multi_hop_source_to_sink() {
        let source = r#"
def handler(request):
    a = request
    b = a
    c = b
    execute(c)
"#;
        let flows = analyze_function(source, Language::Python, &config());
        assert!(!flows.is_empty(), "TP: multi-hop must be detected. Flows: {:?}", flows);
        assert!(flows.iter().any(|f| f.cwes.contains(&89)), "CWE-89");
    }

    #[test]
    fn benchmark_tp_taint_through_string_concat() {
        let source = r#"
def handler(query):
    prefix = "SELECT * FROM "
    sql = prefix + query
    execute(sql)
"#;
        let flows = analyze_function(source, Language::Python, &config());
        assert!(!flows.is_empty(), "TP: taint through concat must be detected. Flows: {:?}", flows);
        assert!(flows.iter().any(|f| f.cwes.contains(&89)), "CWE-89");
    }

    #[test]
    fn benchmark_tp_taint_through_format() {
        let source = r#"
def handler(query):
    sql = "SELECT %s" % query
    execute(sql)
"#;
        let flows = analyze_function(source, Language::Python, &config());
        assert!(!flows.is_empty(), "TP: taint through format must be detected. Flows: {:?}", flows);
        assert!(flows.iter().any(|f| f.cwes.contains(&89)), "CWE-89");
    }

    #[test]
    fn benchmark_tp_taint_through_intermediate_var() {
        let source = r#"
def handler(request):
    user_data = request
    sql = user_data
    execute(sql)
"#;
        let flows = analyze_function(source, Language::Python, &config());
        assert!(!flows.is_empty(), "TP: taint through intermediate var must be detected. Flows: {:?}", flows);
        assert!(flows.iter().any(|f| f.cwes.contains(&89)), "CWE-89");
    }

    #[test]
    fn benchmark_tp_direct_source_to_sink() {
        let source = r#"
def handler(request):
    execute(request)
"#;
        let flows = analyze_function(source, Language::Python, &config());
        assert!(!flows.is_empty(), "TP: direct source→sink must be detected. Flows: {:?}", flows);
        assert!(flows.iter().any(|f| f.cwes.contains(&89)), "CWE-89");
    }

    // --- True Negative: Sanitized flows ---

    #[test]
    fn benchmark_tn_sanitizer_before_sink() {
        let source = r#"
def handler(request):
    safe = parameterize(request)
    execute(safe)
"#;
        let flows = analyze_function(source, Language::Python, &config());
        let unsanitized: Vec<_> = flows.iter().filter(|f| f.cwes.contains(&89) && !f.sanitized).collect();
        assert!(unsanitized.is_empty(), "TN: sanitizer must block flow. Unsanitized: {:?}", unsanitized);
    }

    #[test]
    fn benchmark_tn_escape_before_inner_html() {
        let source = r#"
def render(request):
    safe = escape(request)
    innerHTML(safe)
"#;
        let flows = analyze_function(source, Language::Python, &config());
        let unsanitized: Vec<_> = flows.iter().filter(|f| f.cwes.contains(&79) && !f.sanitized).collect();
        assert!(unsanitized.is_empty(), "TN: escape must block XSS. Unsanitized: {:?}", unsanitized);
    }

    #[test]
    fn benchmark_tn_hardcoded_only() {
        let source = r#"
def handler():
    x = "constant"
    execute(x)
"#;
        let flows = analyze_function(source, Language::Python, &config());
        assert!(flows.is_empty(), "TN: hardcoded value must NOT be flagged. Flows: {:?}", flows);
    }

    // --- False Positive resistance ---

    #[test]
    fn benchmark_fp_similar_var_name_not_tainted() {
        let source = r#"
def handler(request_safe, other):
    x = "SELECT 1"
    execute(x)
"#;
        let flows = analyze_function(source, Language::Python, &config());
        assert!(flows.is_empty(), "FP: request_safe param without flow to sink must NOT be flagged. Flows: {:?}", flows);
    }

    #[test]
    fn benchmark_fp_sink_with_safe_arg_only() {
        let source = r#"
def handler():
    safe = "ls"
    system(safe)
"#;
        let flows = analyze_function(source, Language::Python, &config());
        assert!(flows.is_empty(), "FP: sink with only safe arg must NOT be flagged. Flows: {:?}", flows);
    }

    #[test]
    fn benchmark_fp_sanitizer_applied_before_sink() {
        let source = r#"
def handler(input):
    clean = parameterize(input)
    execute(clean)
"#;
        let flows = analyze_function(source, Language::Python, &config());
        let unsanitized: Vec<_> = flows.iter().filter(|f| f.cwes.contains(&89) && !f.sanitized).collect();
        assert!(unsanitized.is_empty(), "FP: sanitizer applied must not produce FP. Unsanitized: {:?}", unsanitized);
    }

    // --- Inter-procedural ---

    #[test]
    fn benchmark_interproc_taint_crosses_boundary() {
        let db_fn = r#"
def process_db(data):
    execute(data)
"#;
        let handler_fn = r#"
def handler(request):
    process_db(request)
"#;
        let flows = analyze_interproc(
            &[("process_db", db_fn), ("handler", handler_fn)],
            Language::Python,
            &config(),
        );
        assert!(!flows.is_empty(), "Inter-proc: request → process_db → execute must be detected. Flows: {:?}", flows);
        assert!(flows.iter().any(|f| f.cwes.contains(&89)), "CWE-89");
    }

    #[test]
    fn benchmark_interproc_sanitizer_in_callee() {
        let safe_fn = r#"
def safe_query(data):
    clean = parameterize(data)
    execute(clean)
"#;
        let handler_fn = r#"
def handler(request):
    safe_query(request)
"#;
        let flows = analyze_interproc(
            &[("safe_query", safe_fn), ("handler", handler_fn)],
            Language::Python,
            &config(),
        );
        let unsanitized: Vec<_> = flows.iter().filter(|f| f.cwes.contains(&89) && !f.sanitized).collect();
        assert!(unsanitized.is_empty(), "Inter-proc: callee sanitizer must block flow. Unsanitized: {:?}", unsanitized);
    }
}
