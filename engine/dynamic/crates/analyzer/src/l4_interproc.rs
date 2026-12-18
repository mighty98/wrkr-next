//! Level 4: Cross-file inter-procedural taint analysis.
//!
//! Full transitive analysis: follows taint across arbitrary call chains.
//!
//!   routes/users.py:  def search(query): return crud.find_user(query)
//!   crud.py:          def find_user(name): return db.raw_query(name)
//!   db.py:            def raw_query(sql): session.execute(sql)  ← SINK
//!
//! Phase 1: Build per-function summaries (param→sink, param→return).
//! Phase 2: Transitive closure — propagate callee summaries into callers
//!          until fixpoint. After this, search() knows param 0 reaches a
//!          CWE-89 sink 3 hops deep.
//! Phase 3: For each function with tainted entry points (route handler
//!          params matching source patterns), emit issues for any
//!          param→sink paths found in the resolved summary.

use wrkr_core::graph::Graph;
use wrkr_core::issue::{AnalysisLevel, Category, Issue, Severity};
use wrkr_core::symbol::{Kind, Symbol};
use wrkr_parser::Language;
use std::collections::{HashMap, HashSet};

/// Maximum depth for transitive summary resolution to prevent infinite loops.
const MAX_FIXPOINT_ITERATIONS: usize = 20;

/// Per-function summary capturing how params flow to sinks and returns.
#[derive(Debug, Clone)]
struct TransitiveSummary {
    name: String,
    file: String,
    /// Which parameters flow to return (index → true)
    param_to_return: Vec<bool>,
    /// Which parameters reach sinks: param_index → set of CWEs
    param_to_sink: HashMap<usize, HashSet<u32>>,
    /// Call sites: (param_index_of_caller, callee_name, param_index_of_callee)
    call_edges: Vec<(usize, String, usize)>,
    /// Chain descriptions for reporting: param_index → vec of "fn_a() → fn_b() → sink"
    chains: HashMap<usize, Vec<String>>,
}

pub fn run(graph: &Graph, _root: &std::path::Path) -> Vec<Issue> {
    run_with_config(graph, _root, None)
}

pub fn run_with_config(graph: &Graph, _root: &std::path::Path, taint_config: Option<&wrkr_proof::TaintConfig>) -> Vec<Issue> {
    let owned_config;
    let config = match taint_config {
        Some(c) => c,
        None => {
            owned_config = wrkr_proof::default_web_config();
            &owned_config
        }
    };
    let all_syms = graph.all_symbols();
    let mut issues = Vec::new();

    // Build file lookup
    let sym_file: HashMap<String, String> = all_syms.iter()
        .filter(|s| matches!(s.kind, Kind::Function | Kind::Method))
        .filter_map(|s| graph.file_path(s.file_id).map(|f| (s.name.clone(), f)))
        .collect();

    // Phase 1: Build per-function summaries
    let mut summaries: HashMap<String, TransitiveSummary> = HashMap::new();

    for sym in &all_syms {
        if !matches!(sym.kind, Kind::Function | Kind::Method) {
            continue;
        }
        let source = sym.source();
        if source.len() < 30 {
            continue;
        }
        let file = match graph.file_path(sym.file_id) {
            Some(f) => f,
            None => continue,
        };
        let lang = match Language::from_path(std::path::Path::new(&file)) {
            Some(l) => l,
            None => continue,
        };

        if let Some(summary) = build_summary(&sym.name, &source, lang, &file, &config) {
            summaries.insert(sym.name.clone(), summary);
        }
    }

    // Phase 2: Transitive closure — propagate callee summaries into callers
    for _iteration in 0..MAX_FIXPOINT_ITERATIONS {
        let mut changed = false;
        let snapshot: HashMap<String, TransitiveSummary> = summaries.clone();

        for (_, summary) in summaries.iter_mut() {
            for (caller_param, callee_name, callee_param) in &summary.call_edges {
                if let Some(callee_summary) = snapshot.get(callee_name.as_str()) {
                    // If callee's param reaches a sink, the caller's param also reaches that sink
                    if let Some(callee_sink_cwes) = callee_summary.param_to_sink.get(callee_param) {
                        let caller_sinks = summary.param_to_sink.entry(*caller_param).or_default();
                        let before = caller_sinks.len();
                        caller_sinks.extend(callee_sink_cwes);
                        if caller_sinks.len() > before {
                            changed = true;
                            // Build chain description
                            let chain = if let Some(callee_chains) = callee_summary.chains.get(callee_param) {
                                callee_chains.iter()
                                    .map(|c| format!("{}() → {}", callee_name, c))
                                    .collect::<Vec<_>>()
                            } else {
                                vec![format!("{}() → sink", callee_name)]
                            };
                            summary.chains.entry(*caller_param).or_default().extend(chain);
                        }
                    }

                    // If callee propagates param→return, and caller uses the
                    // return value in further calls, we'll catch that in the next
                    // iteration via the call_edges already recorded.
                }
            }
        }

        if !changed {
            break;
        }
    }

    // Phase 3: For each function with tainted entry points, emit issues
    for sym in &all_syms {
        if !matches!(sym.kind, Kind::Function | Kind::Method) {
            continue;
        }
        let source = sym.source();
        if source.len() < 30 {
            continue;
        }
        let file = match graph.file_path(sym.file_id) {
            Some(f) => f,
            None => continue,
        };
        let lang = match Language::from_path(std::path::Path::new(&file)) {
            Some(l) => l,
            None => continue,
        };

        let summary = match summaries.get(&sym.name) {
            Some(s) => s,
            None => continue,
        };

        // Check which params are tainted (match source patterns)
        let cfg = match wrkr_proof::build_cfg(&source, lang) {
            Some(c) => c,
            None => continue,
        };
        let ssa = wrkr_proof::build_ssa(&cfg, &source);

        let mut tainted_params: HashMap<usize, HashSet<u32>> = HashMap::new();
        for (idx, param) in ssa.params.iter().enumerate() {
            for src_pattern in &config.sources {
                if let wrkr_proof::MatchRule::ParamName(name) = &src_pattern.match_rule {
                    if param.name == *name {
                        tainted_params.entry(idx).or_default()
                            .extend(src_pattern.cwes.iter());
                    }
                }
            }
        }

        if tainted_params.is_empty() {
            continue;
        }

        // Emit issues where tainted params reach sinks (including transitive)
        for (param_idx, source_cwes) in &tainted_params {
            if let Some(sink_cwes) = summary.param_to_sink.get(param_idx) {
                let hitting: Vec<u32> = source_cwes.intersection(sink_cwes).copied().collect();

                // Deduplicate: skip if L3 already caught this as intra-function
                // (L3 emits DIM2xx codes; we emit DIM4xx only for multi-hop)
                let chains = summary.chains.get(param_idx);
                let is_multi_hop = chains.map_or(false, |c| !c.is_empty());

                if hitting.is_empty() || !is_multi_hop {
                    continue;
                }

                let param_name = if *param_idx < ssa.params.len() {
                    ssa.params[*param_idx].name.clone()
                } else {
                    format!("arg_{}", param_idx)
                };

                let chain_desc = chains.map(|c| c.join(" | ")).unwrap_or_default();

                for cwe in &hitting {
                    let (msg, sev) = cwe_message(*cwe);

                    issues.push(Issue {
                        file: file.clone(),
                        line: 1,
                        col: 0,
                        end_line: 1,
                        end_col: 0,
                        severity: sev,
                        category: Category::Security,
                        code: cwe_to_code(*cwe),
                        message: format!(
                            "[{}] CWE-{}: {} (chain: param '{}' → {})",
                            sym.name, cwe, msg, param_name, chain_desc
                        ),
                        level: AnalysisLevel::DataFlow,
                        fix: None,
                    });
                }
            }
        }
    }

    issues
}

/// Build a summary for a single function: which params flow to sinks,
/// which flow to return, and what calls are made with param-derived values.
fn build_summary(
    fn_name: &str,
    source: &str,
    lang: Language,
    file: &str,
    config: &wrkr_proof::TaintConfig,
) -> Option<TransitiveSummary> {
    let cfg = wrkr_proof::build_cfg(source, lang)?;
    let ssa = wrkr_proof::build_ssa(&cfg, source);

    let mut param_to_return = vec![false; ssa.params.len()];
    let mut param_to_sink: HashMap<usize, HashSet<u32>> = HashMap::new();
    let mut call_edges: Vec<(usize, String, usize)> = Vec::new();

    // Track which SSA vars derive from which params
    let mut var_to_param: HashMap<wrkr_proof::SsaVar, HashSet<usize>> = HashMap::new();
    for (idx, param) in ssa.params.iter().enumerate() {
        var_to_param.entry(param.clone()).or_default().insert(idx);
    }

    for block in &ssa.blocks {
        for inst in &block.insts {
            match inst {
                wrkr_proof::SsaInst::Assign { target, uses, original_span } => {
                    let mut derived_from: HashSet<usize> = HashSet::new();
                    for u in uses {
                        if let Some(params) = var_to_param.get(u) {
                            derived_from.extend(params);
                        }
                    }
                    if !derived_from.is_empty() {
                        var_to_param.insert(target.clone(), derived_from.clone());
                    }

                    // Check if RHS contains a sink call (assign-with-call pattern)
                    if original_span.0 < original_span.1 && original_span.1 <= source.len() {
                        let rhs = &source[original_span.0..original_span.1];
                        for sink in &config.sinks {
                            if let wrkr_proof::MatchRule::FunctionName(name) = &sink.match_rule {
                                if rhs.contains(&format!(".{}(", name)) || rhs.contains(&format!("{}(", name)) {
                                    for u in uses {
                                        if let Some(params) = var_to_param.get(u) {
                                            for &p in params {
                                                param_to_sink.entry(p).or_default()
                                                    .extend(sink.cwes.iter());
                                            }
                                        }
                                    }
                                }
                            }
                        }

                        // Track calls to other functions for transitive resolution
                        let callee = extract_callee_name(rhs);
                        if let Some(callee_name) = callee {
                            for (arg_idx, u) in uses.iter().enumerate() {
                                if let Some(params) = var_to_param.get(u) {
                                    for &p in params {
                                        call_edges.push((p, callee_name.clone(), arg_idx));
                                    }
                                }
                            }
                        }
                    }
                }
                wrkr_proof::SsaInst::Declare { target, init_uses, .. } => {
                    let mut derived_from: HashSet<usize> = HashSet::new();
                    for u in init_uses {
                        if let Some(params) = var_to_param.get(u) {
                            derived_from.extend(params);
                        }
                    }
                    if !derived_from.is_empty() {
                        var_to_param.insert(target.clone(), derived_from);
                    }
                }
                wrkr_proof::SsaInst::Call { callee_span, arg_uses, .. } => {
                    if callee_span.0 >= callee_span.1 || callee_span.1 > source.len() {
                        continue;
                    }
                    let callee_text = &source[callee_span.0..callee_span.1];
                    let fn_name_part = callee_text.rsplit('.').next().unwrap_or(callee_text);
                    let fn_name_part = fn_name_part.rsplit("::").next().unwrap_or(fn_name_part);

                    // Check direct sink calls
                    for sink in &config.sinks {
                        if matches_sink(callee_text, &sink.match_rule) {
                            for arg in arg_uses {
                                if let Some(params) = var_to_param.get(arg) {
                                    for &p in params {
                                        param_to_sink.entry(p).or_default()
                                            .extend(sink.cwes.iter());
                                    }
                                }
                            }
                        }
                    }

                    // Record call edges for transitive resolution
                    for (arg_idx, arg) in arg_uses.iter().enumerate() {
                        if let Some(params) = var_to_param.get(arg) {
                            for &p in params {
                                call_edges.push((p, fn_name_part.to_string(), arg_idx));
                            }
                        }
                    }

                    // Propagate taint through call return value
                    if let Some(def) = inst.def() {
                        let mut derived: HashSet<usize> = HashSet::new();
                        for arg in arg_uses {
                            if let Some(params) = var_to_param.get(arg) {
                                derived.extend(params);
                            }
                        }
                        if !derived.is_empty() {
                            var_to_param.insert(def.clone(), derived);
                        }
                    }
                }
                wrkr_proof::SsaInst::Return { value: Some(v), .. } => {
                    if let Some(params) = var_to_param.get(v) {
                        for &p in params {
                            if p < param_to_return.len() {
                                param_to_return[p] = true;
                            }
                        }
                    }
                }
                wrkr_proof::SsaInst::Phi(phi) => {
                    let mut derived: HashSet<usize> = HashSet::new();
                    for (_, src) in &phi.sources {
                        if let Some(params) = var_to_param.get(src) {
                            derived.extend(params);
                        }
                    }
                    if !derived.is_empty() {
                        var_to_param.insert(phi.target.clone(), derived);
                    }
                }
                _ => {}
            }
        }
    }

    Some(TransitiveSummary {
        name: fn_name.to_string(),
        file: file.to_string(),
        param_to_return,
        param_to_sink,
        call_edges,
        chains: HashMap::new(),
    })
}

/// Extract callee function name from an RHS expression.
/// "crud.find_user(query)" → "find_user"
/// "process(data)" → "process"
fn extract_callee_name(rhs: &str) -> Option<String> {
    let paren = rhs.find('(')?;
    let before_paren = rhs[..paren].trim();
    if before_paren.is_empty() {
        return None;
    }
    let name = before_paren.rsplit('.').next().unwrap_or(before_paren);
    let name = name.rsplit("::").next().unwrap_or(name);
    if name.is_empty() || name.starts_with('"') || name.starts_with('\'') || name.starts_with('f') {
        return None;
    }
    Some(name.to_string())
}

fn matches_sink(callee: &str, rule: &wrkr_proof::MatchRule) -> bool {
    match rule {
        wrkr_proof::MatchRule::FunctionName(name) => {
            callee == name.as_str()
                || callee.ends_with(&format!(".{}", name))
                || callee.ends_with(&format!("::{}", name))
        }
        wrkr_proof::MatchRule::ModuleFunction { module, function } => {
            callee.contains(module.as_str()) && callee.ends_with(function.as_str())
        }
        wrkr_proof::MatchRule::ReceiverMethod { method, .. } => {
            callee.ends_with(&format!(".{}", method))
        }
        wrkr_proof::MatchRule::ParamName(_) => false,
    }
}

fn cwe_message(cwe: u32) -> (&'static str, Severity) {
    match cwe {
        89 => ("SQL injection via cross-file call chain", Severity::Error),
        78 => ("Command injection via cross-file call chain", Severity::Error),
        79 => ("XSS via cross-file call chain", Severity::Error),
        22 => ("Path traversal via cross-file call chain", Severity::Warning),
        94 => ("Code injection via cross-file call chain", Severity::Error),
        117 => ("Log injection via cross-file call chain", Severity::Warning),
        502 => ("Unsafe deserialization via cross-file call chain", Severity::Error),
        918 => ("SSRF via cross-file call chain", Severity::Warning),
        1333 => ("ReDoS via cross-file call chain", Severity::Warning),
        _ => ("Tainted data reaches sink via cross-file call chain", Severity::Warning),
    }
}

fn cwe_to_code(cwe: u32) -> &'static str {
    match cwe {
        22 => "DIM422",
        78 => "DIM478",
        79 => "DIM479",
        89 => "DIM489",
        94 => "DIM494",
        117 => "DIM417",
        502 => "DIM4502",
        918 => "DIM4918",
        1333 => "DIM41333",
        _ => "DIM499",
    }
}
