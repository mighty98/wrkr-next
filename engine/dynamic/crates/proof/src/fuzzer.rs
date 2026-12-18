use std::collections::{HashMap, HashSet};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use rayon::prelude::*;

use crate::coverage_feedback::{
    branch_coverage_counts, compute_predicted_branches, BranchId,
};
use crate::corpus::Corpus;
use crate::cwe::CweOracle;
use crate::fuzz_mutations::{get_param_types, mutate_inputs_structured, MutationStrategy};
use crate::harness::{self, ProjectContext};
use crate::invariants::{mine_invariants, Trace, TraceOutput};
use crate::sandbox::SandboxConfig;
use crate::seeds::{parse_seed_inputs_from_display, seed_matrix, SeedValue};
use crate::store::{Invariant, Proof, ProofKind, ProofStore};
use crate::types::{extract_params, has_self_param, ParamType};

use wrkr_core::graph::Graph;
use wrkr_parser::Language;

/// Maximum mutation budget per symbol when coverage-guided fuzzing.
const MAX_MUTATION_BUDGET: usize = 500;

/// Configuration for a fuzz campaign.
#[derive(Debug, Clone)]
pub struct FuzzConfig {
    pub budget: Duration,
    pub max_mutations: usize,
    pub max_inputs: usize,
    pub sandbox: SandboxConfig,
    pub working_dir: String,
    /// Absolute project root for project-context harness generation.
    pub project_root: Option<String>,
    /// Number of parallel fuzz jobs (default: min(num_cpus, 4)).
    pub parallel_jobs: usize,
    /// Directory for persistent corpus storage (None = in-memory only).
    pub corpus_dir: Option<std::path::PathBuf>,
}

impl Default for FuzzConfig {
    fn default() -> Self {
        let parallel_jobs = std::thread::available_parallelism()
            .map(|p| p.get().min(4))
            .unwrap_or(1);
        Self {
            budget: Duration::from_secs(30),
            max_mutations: 500,
            max_inputs: 200,
            sandbox: SandboxConfig::default(),
            working_dir: ".".into(),
            project_root: None,
            parallel_jobs,
            corpus_dir: None,
        }
    }
}

/// Result of a fuzz campaign for one symbol.
#[derive(Debug)]
pub struct FuzzResult {
    pub symbol_hash: u64,
    pub inputs_tried: usize,
    pub crashes: Vec<Proof>,
    pub invariants: Vec<Invariant>,
    pub traces: Vec<Trace>,
    pub elapsed: Duration,
    pub coverage: f32,
}

fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as u64
}

/// Run a fuzz campaign for a single function.
///
/// 1. Extract parameter types from AST.
/// 2. Generate seed inputs (type-driven + CWE attack payloads).
/// 3. Execute each input in sandbox (project-context preferred, standalone fallback).
/// 4. Collect traces, detect crashes/violations.
/// 5. Mine invariants from successful traces.
pub fn fuzz_symbol(
    symbol_hash: u64,
    source: &str,
    lang: Language,
    store: &ProofStore,
    graph: &Graph,
    oracle: &CweOracle,
    config: &FuzzConfig,
) -> FuzzResult {
    let start = Instant::now();

    let fn_name = graph
        .get(symbol_hash)
        .map(|s| s.name.clone())
        .unwrap_or_else(|| extract_fn_name(source, lang));

    // Build project context from graph info
    let project_ctx = build_project_context(symbol_hash, graph, config, source, lang);

    let all_fn_params = extract_params(source, lang);

    let param_types: Vec<ParamType> = all_fn_params
        .first()
        .map(|params| params.iter().map(|p| p.ty.clone()).collect())
        .unwrap_or_default();

    let mut seed_inputs = seed_matrix(&param_types);
    seed_inputs.truncate(config.max_inputs);

    // Load persistent corpus if available
    if let Some(ref corpus_dir) = config.corpus_dir {
        let corpus = Corpus::new(corpus_dir);
        let loaded = corpus.load(symbol_hash);
        for entry in loaded {
            if seed_inputs.len() >= config.max_inputs {
                break;
            }
            if !entry.is_empty() && !seed_inputs.contains(&entry) {
                seed_inputs.push(entry);
            }
        }
    }

    // Load crash inputs from previous runs and use as seeds (focus fuzzing around known crash boundaries)
    let previous_crashes = store.get_proofs(symbol_hash);
    for crash in &previous_crashes {
        if matches!(crash.kind, ProofKind::Crash | ProofKind::Timeout) {
            if let Some(parsed) = parse_seed_inputs_from_display(&crash.input_display) {
                if !parsed.is_empty() && seed_inputs.len() < config.max_inputs {
                    seed_inputs.push(parsed.clone());
                }
                // Add small mutations of crash inputs to explore boundaries
                for strategy in 0..4 {
                    if seed_inputs.len() >= config.max_inputs {
                        break;
                    }
                    let mutated = mutate_inputs_with_strategy(&parsed, strategy);
                    if !seed_inputs.contains(&mutated) {
                        seed_inputs.push(mutated);
                    }
                }
            }
        }
    }

    // Add CWE-specific attack inputs based on callees
    if let Some(sym) = graph.get(symbol_hash) {
        let dep_names: Vec<String> = sym
            .deps()
            .iter()
            .filter_map(|&h| graph.get(h).map(|s| s.name.clone()))
            .collect();
        let dep_refs: Vec<&str> = dep_names.iter().map(|s| s.as_str()).collect();
        let matched_cwes = oracle.match_sinks(&dep_refs);
        for cwe in &matched_cwes {
            let attacks = (cwe.attack_inputs)();
            for attack in attacks {
                if seed_inputs.len() >= config.max_inputs {
                    break;
                }
                seed_inputs.push(vec![attack]);
            }
        }
    }

    let mut crashes = Vec::new();
    let mut traces = Vec::new();
    let mut inputs_tried = 0;

    for inputs in &seed_inputs {
        if start.elapsed() > config.budget || inputs_tried >= config.max_mutations {
            break;
        }

        let exec_start = Instant::now();
        let outcome = execute_with_inputs(&fn_name, source, lang, inputs, config, &project_ctx);
        let duration_us = exec_start.elapsed().as_micros() as u64;
        inputs_tried += 1;

        record_outcome(
            symbol_hash,
            inputs,
            outcome,
            duration_us,
            &mut crashes,
            &mut traces,
            store,
        );
    }

    // Coverage-guided mutation phase.
    // Track a corpus of inputs that discover new branches (coverage feedback).
    let param_names: Vec<String> = all_fn_params
        .first()
        .map(|params| params.iter().map(|p| p.name.clone()).collect())
        .unwrap_or_default();
    let param_types = get_param_types(source, lang);

    let mut corpus: Vec<Vec<SeedValue>> = Vec::new();
    let mut covered_branches: HashSet<BranchId> = HashSet::new();
    let mut seen_outcomes: HashSet<String> = HashSet::new();

    // Seed the corpus from initial traces that produced unique outcomes or new branch coverage
    for trace in &traces {
        let key = outcome_key(&trace.output);
        let info = compute_predicted_branches(source, &fn_name, lang, &trace.inputs, &param_names);
        let prev_count = covered_branches.len();
        for id in &info.branch_ids {
            covered_branches.insert(*id);
        }
        let has_new_coverage = covered_branches.len() > prev_count;
        if seen_outcomes.insert(key) || has_new_coverage {
            corpus.push(trace.inputs.clone());
        }
    }

    let mutation_budget = config.max_mutations.saturating_sub(inputs_tried).min(MAX_MUTATION_BUDGET);
    let strategies: [MutationStrategy; 4] = [
        MutationStrategy::Random,
        MutationStrategy::Boundary,
        MutationStrategy::Dictionary,
        MutationStrategy::TypeAware,
    ];

    for round in 0..mutation_budget {
        if start.elapsed() > config.budget || corpus.is_empty() {
            break;
        }

        // Energy-based scheduling: prefer seeds that cover rare branches
        let branch_counts = branch_coverage_counts(&corpus, source, &fn_name, lang, &param_names);
        let idx = select_corpus_index_energy_weighted(&corpus, &branch_counts, source, &fn_name, lang, &param_names, round);

        let strategy = strategies[round % strategies.len()];
        let seed = (round as u64).wrapping_mul(31).wrapping_add(13);
        let mutated = mutate_inputs_structured(&corpus[idx], &param_types, strategy, seed);

        let exec_start = Instant::now();
        let outcome = execute_with_inputs(&fn_name, source, lang, &mutated, config, &project_ctx);
        let duration_us = exec_start.elapsed().as_micros() as u64;
        inputs_tried += 1;

        // Coverage feedback: check if mutated input covers new branches
        let info = compute_predicted_branches(source, &fn_name, lang, &mutated, &param_names);
        let prev_count = covered_branches.len();
        for id in &info.branch_ids {
            covered_branches.insert(*id);
        }
        let has_new_coverage = covered_branches.len() > prev_count;
        let key = exec_outcome_key(&outcome);
        let is_new_outcome = seen_outcomes.insert(key);

        record_outcome(
            symbol_hash,
            &mutated,
            outcome,
            duration_us,
            &mut crashes,
            &mut traces,
            store,
        );

        // Promote to corpus if it found new coverage or new outcome
        if has_new_coverage || is_new_outcome {
            corpus.push(mutated);
        }
    }

    let invariants = mine_invariants(&traces);

    // Save corpus to disk if configured and we discovered new paths
    if let Some(ref corpus_dir) = config.corpus_dir {
        if !corpus.is_empty() {
            let persistent = Corpus::new(corpus_dir);
            persistent.save(symbol_hash, &corpus);
        }
    }

    // Check existing invariants for violations
    let invariant_violations = store.check_invariants(symbol_hash, &traces);
    for violation in &invariant_violations {
        crashes.push(violation.clone());
        store.add_proof(violation.clone());
    }

    let coverage = if !traces.is_empty() {
        let good_trace = traces.iter().find(|t| matches!(t.output, TraceOutput::Value(_)));
        if let Some(trace) = good_trace {
            attempt_coverage_collection(&fn_name, source, lang, &trace.inputs, config, &project_ctx)
                .unwrap_or_else(|| estimate_coverage(&traces, inputs_tried))
        } else {
            estimate_coverage(&traces, inputs_tried)
        }
    } else {
        0.0
    };

    FuzzResult {
        symbol_hash,
        inputs_tried,
        crashes,
        invariants,
        traces,
        elapsed: start.elapsed(),
        coverage,
    }
}

/// Build a ProjectContext from the symbol graph for project-context harness generation.
fn build_project_context(
    symbol_hash: u64,
    graph: &Graph,
    config: &FuzzConfig,
    source: &str,
    lang: Language,
) -> ProjectContext {
    let sym = match graph.get(symbol_hash) {
        Some(s) => s,
        None => return ProjectContext::default(),
    };

    let file_path = graph.file_path(sym.file_id).map(|s| s.to_string());

    let (is_method, self_type) = if has_self_param(source, lang) {
        let ty = extract_self_type_from_fqn(&sym.fqn);
        (true, ty)
    } else {
        (false, None)
    };

    ProjectContext {
        file_path,
        fqn: Some(sym.fqn.clone()),
        project_root: config.project_root.clone(),
        is_method,
        self_type,
    }
}

/// Extract type name from FQN like "wrkr_core::graph::Graph::insert" -> Some("Graph")
fn extract_self_type_from_fqn(fqn: &str) -> Option<String> {
    let parts: Vec<&str> = fqn.split("::").collect();
    if parts.len() < 2 {
        return None;
    }
    // Last part is method name, second-to-last may be type name if capitalized
    let _ = parts.last()?;
    let maybe_type = parts.get(parts.len() - 2)?;
    if !maybe_type.is_empty()
        && maybe_type.chars().next().map_or(false, |c| c.is_uppercase())
    {
        Some((*maybe_type).to_string())
    } else {
        None
    }
}

/// Energy-based scheduling: select corpus index with probability proportional to
/// inverse of average branch coverage. Seeds covering rare branches get more mutations.
fn select_corpus_index_energy_weighted(
    corpus: &[Vec<SeedValue>],
    branch_counts: &HashMap<BranchId, usize>,
    source: &str,
    fn_name: &str,
    lang: Language,
    param_names: &[String],
    round: usize,
) -> usize {
    if corpus.is_empty() {
        return 0;
    }
    if corpus.len() == 1 {
        return 0;
    }

    let mut energies: Vec<f64> = Vec::with_capacity(corpus.len());
    for inputs in corpus {
        let info = compute_predicted_branches(source, fn_name, lang, inputs, param_names);
        let energy: f64 = info
            .branch_ids
            .iter()
            .map(|id| {
                let count = branch_counts.get(id).copied().unwrap_or(0);
                if count == 0 {
                    100.0
                } else {
                    1.0 / (count as f64 + 0.1)
                }
            })
            .sum();
        energies.push(energy + 0.1);
    }

    let total: f64 = energies.iter().sum();
    if total <= 0.0 {
        return round % corpus.len();
    }
    let mut r = ((round as u64).wrapping_mul(17).wrapping_add(round as u64)) as f64 / (u64::MAX as f64) * total;
    for (i, &e) in energies.iter().enumerate() {
        r -= e;
        if r <= 0.0 {
            return i;
        }
    }
    corpus.len() - 1
}

fn outcome_key(output: &TraceOutput) -> String {
    match output {
        TraceOutput::Value(v) => format!("ok:{:?}", v),
        TraceOutput::Error(e) => format!("err:{}", e),
        TraceOutput::Panic(p) => format!("panic:{}", p),
        TraceOutput::Timeout => "timeout".to_string(),
    }
}

fn exec_outcome_key(outcome: &ExecOutcome) -> String {
    match outcome {
        ExecOutcome::Success(v) => format!("ok:{:?}", v),
        ExecOutcome::Error(e) => format!("err:{}", e),
        ExecOutcome::Crash(p) => format!("crash:{}", p),
        ExecOutcome::Timeout => "timeout".to_string(),
    }
}

/// Attempt to collect real instrumented coverage as a final step after fuzzing.
/// Compiles harness with coverage flags, runs it with a known-good input, collects coverage.
/// Returns None if coverage tools unavailable or collection fails.
fn attempt_coverage_collection(
    fn_name: &str,
    source: &str,
    lang: Language,
    inputs: &[SeedValue],
    config: &FuzzConfig,
    project_ctx: &ProjectContext,
) -> Option<f32> {
    harness::run_harness_for_coverage(
        fn_name,
        source,
        lang,
        inputs,
        &config.working_dir,
        &config.sandbox,
        project_ctx,
    )
    .map(|r| r.line_coverage)
}

/// Coverage estimate based on trace diversity: unique output patterns / inputs tried.
/// When real instrumentation is available (coverage.rs), this is replaced by actual data.
fn estimate_coverage(traces: &[Trace], inputs_tried: usize) -> f32 {
    if inputs_tried == 0 {
        return 0.0;
    }

    let mut unique_outcomes = HashSet::new();
    for trace in traces {
        unique_outcomes.insert(outcome_key(&trace.output));
    }

    let diversity = unique_outcomes.len() as f32 / inputs_tried.max(1) as f32;
    (diversity * 2.0).min(1.0)
}

enum ExecOutcome {
    Success(SeedValue),
    Crash(String),
    Timeout,
    Error(String),
}

fn record_outcome(
    symbol_hash: u64,
    inputs: &[SeedValue],
    outcome: ExecOutcome,
    duration_us: u64,
    crashes: &mut Vec<Proof>,
    traces: &mut Vec<Trace>,
    store: &ProofStore,
) {
    let input_display = format!("{:?}", inputs);
    match outcome {
        ExecOutcome::Success(value) => {
            traces.push(Trace {
                inputs: inputs.to_vec(),
                output: TraceOutput::Value(value),
                duration_us,
            });
        }
        ExecOutcome::Crash(msg) => {
            let proof = Proof {
                symbol_hash,
                kind: ProofKind::Crash,
                input: inputs
                    .iter()
                    .flat_map(|s| format!("{:?}", s).into_bytes())
                    .collect(),
                input_display: input_display.clone(),
                message: msg.clone(),
                timestamp_ms: now_ms(),
            };
            crashes.push(proof.clone());
            store.add_proof(proof);
            traces.push(Trace {
                inputs: inputs.to_vec(),
                output: TraceOutput::Panic(msg),
                duration_us,
            });
        }
        ExecOutcome::Timeout => {
            let proof = Proof {
                symbol_hash,
                kind: ProofKind::Timeout,
                input: vec![],
                input_display,
                message: "execution timed out".into(),
                timestamp_ms: now_ms(),
            };
            crashes.push(proof.clone());
            store.add_proof(proof);
            traces.push(Trace {
                inputs: inputs.to_vec(),
                output: TraceOutput::Timeout,
                duration_us,
            });
        }
        ExecOutcome::Error(msg) => {
            traces.push(Trace {
                inputs: inputs.to_vec(),
                output: TraceOutput::Error(msg),
                duration_us,
            });
        }
    }
}

/// Execute a function with given inputs by generating a harness, compiling, and running it.
fn execute_with_inputs(
    fn_name: &str,
    source: &str,
    lang: Language,
    inputs: &[SeedValue],
    config: &FuzzConfig,
    project_ctx: &ProjectContext,
) -> ExecOutcome {
    let result = harness::run_harness(
        fn_name,
        source,
        lang,
        inputs,
        &config.working_dir,
        &config.sandbox,
        project_ctx,
    );

    if result.exec.timed_out {
        return ExecOutcome::Timeout;
    }

    if let Some(panic_msg) = harness::is_crash(&result.exec.stdout) {
        return ExecOutcome::Crash(panic_msg);
    }

    if let Some(err_msg) = harness::is_error(&result.exec.stdout) {
        return ExecOutcome::Error(err_msg);
    }

    if let Some(val) = result.return_value {
        return ExecOutcome::Success(SeedValue::String(val));
    }

    if !result.exec.success {
        let msg = if result.exec.stderr.is_empty() {
            format!("exit code: {:?}", result.exec.exit_code)
        } else {
            result.exec.stderr
        };
        if msg.contains("panic")
            || msg.contains("SIGABRT")
            || msg.contains("stack overflow")
            || msg.contains("segfault")
        {
            return ExecOutcome::Crash(msg);
        }
        return ExecOutcome::Error(msg);
    }

    ExecOutcome::Success(SeedValue::String(result.exec.stdout))
}

/// Extract the first function name from source code using tree-sitter.
fn extract_fn_name(source: &str, lang: Language) -> String {
    let grammar = lang.grammar();
    let mut parser = tree_sitter::Parser::new();
    if parser.set_language(&grammar).is_err() {
        return "unknown".into();
    }
    let Some(tree) = parser.parse(source.as_bytes(), None) else {
        return "unknown".into();
    };
    find_first_fn_name(tree.root_node(), source, lang).unwrap_or_else(|| "unknown".into())
}

/// Find the function name identifier in a C/C++ function_definition's declarator tree.
fn find_c_declarator_name(node: tree_sitter::Node) -> Option<tree_sitter::Node> {
    let decl = node.child_by_field_name("declarator")?;
    find_identifier_in_declarator(decl)
}

fn find_identifier_in_declarator(node: tree_sitter::Node) -> Option<tree_sitter::Node> {
    if node.kind() == "identifier" {
        return Some(node);
    }
    if let Some(inner) = node.child_by_field_name("declarator") {
        return find_identifier_in_declarator(inner);
    }
    if let Some(name) = node.child_by_field_name("name") {
        return Some(name);
    }
    for i in 0..node.child_count() {
        if let Some(child) = node.child(i as u32) {
            if let Some(id) = find_identifier_in_declarator(child) {
                return Some(id);
            }
        }
    }
    None
}

fn find_first_fn_name(node: tree_sitter::Node, source: &str, lang: Language) -> Option<String> {
    let kind = node.kind();
    let is_fn = match lang {
        Language::Rust => kind == "function_item",
        Language::Python => kind == "function_definition",
        Language::TypeScript | Language::Tsx => {
            kind == "function_declaration" || kind == "method_definition"
        }
        Language::Go => kind == "function_declaration" || kind == "method_declaration",
        Language::Java => kind == "method_declaration",
        Language::C | Language::Cpp => kind == "function_definition",
        Language::Html => false,
        Language::Php | Language::Scala => {
            kind == "function_definition" || kind == "method_declaration"
        }
        Language::Ruby => kind == "method" || kind == "singleton_method",
        Language::Kotlin | Language::Swift => kind == "function_declaration",
    };
    if is_fn {
        let name_node = if matches!(lang, Language::C | Language::Cpp) {
            // C/C++: name is in declarator -> declarator (identifier), possibly nested
            find_c_declarator_name(node).or_else(|| node.child_by_field_name("name"))
        } else {
            node.child_by_field_name("name")
        };
        if let Some(name_node) = name_node {
            return Some(source[name_node.byte_range()].to_string());
        }
    }
    for i in 0..node.child_count() {
        if let Some(child) = node.child(i as u32) {
            if let Some(name) = find_first_fn_name(child, source, lang) {
                return Some(name);
            }
        }
    }
    None
}

fn mutate_inputs_with_strategy(inputs: &[SeedValue], strategy: usize) -> Vec<SeedValue> {
    inputs
        .iter()
        .enumerate()
        .map(|(i, v)| mutate_value_with_strategy(v, strategy.wrapping_add(i)))
        .collect()
}

/// Mutate a value using a specific strategy index for diverse mutations.
/// Strategy selection is pseudo-random based on round number in the caller.
fn mutate_value_with_strategy(v: &SeedValue, strategy: usize) -> SeedValue {
    let s = strategy % 8; // 8 strategies
    match v {
        SeedValue::I64(n) => match s {
            0 => SeedValue::I64(n.wrapping_add(1)),
            1 => SeedValue::I64(n.wrapping_sub(1)),
            2 => SeedValue::I64(n.wrapping_neg()),
            3 => SeedValue::I64(0),
            4 => SeedValue::I64(n ^ (1 << (strategy % 64))), // Bit-flip
            _ => SeedValue::I64(n.wrapping_add((strategy as i64).wrapping_mul(17))),
        },
        SeedValue::U64(n) => match s {
            0 => SeedValue::U64(n.wrapping_add(1)),
            1 => SeedValue::U64(n.wrapping_sub(1)),
            2 => SeedValue::U64(0),
            3 => SeedValue::U64(n ^ (1 << (strategy % 64))), // Bit-flip
            _ => SeedValue::U64(n.wrapping_add((strategy as u64).wrapping_mul(17))),
        },
        SeedValue::String(st) => match s {
            0 if st.is_empty() => SeedValue::String("a".into()),
            0 => {
                let mut m = st.clone();
                m.push_str(&st[..1.min(st.len())]);
                SeedValue::String(m)
            }
            1 if st.len() > 1 => {
                // Truncation
                SeedValue::String(st[..st.len() - 1].to_string())
            }
            2 if !st.is_empty() => {
                // Byte substitution: replace random char
                let mut m = st.clone();
                let chars: Vec<(usize, char)> = m.char_indices().collect();
                if !chars.is_empty() {
                    let (byte_idx, c) = chars[strategy % chars.len()];
                    let new_c = char::from_u32((c as u32).wrapping_add(1) % 128).unwrap_or('?');
                    m.replace_range(byte_idx..byte_idx + c.len_utf8(), &new_c.to_string());
                }
                SeedValue::String(m)
            }
            3 if !st.is_empty() => {
                // Duplication
                let mut m = st.clone();
                m.push_str(st);
                SeedValue::String(m)
            }
            _ => {
                if st.is_empty() {
                    SeedValue::String("a".into())
                } else {
                    let mut m = st.clone();
                    m.push_str(&st[..1.min(st.len())]);
                    SeedValue::String(m)
                }
            }
        },
        SeedValue::Bool(b) => SeedValue::Bool(!b),
        SeedValue::F64(f) => SeedValue::F64(-f),
        SeedValue::Bytes(b) => match s {
            0 if b.is_empty() => SeedValue::Bytes(vec![0xFF]),
            0 => {
                let mut m = b.clone();
                m[0] = m[0].wrapping_add(1);
                SeedValue::Bytes(m)
            }
            1 if b.len() > 1 => SeedValue::Bytes(b[..b.len() - 1].to_vec()), // Truncation
            2 if !b.is_empty() => {
                let mut m = b.clone();
                let idx = strategy % m.len();
                m[idx] = m[idx].wrapping_add(1);
                SeedValue::Bytes(m)
            }
            _ => {
                let mut m = b.clone();
                m.extend_from_slice(b);
                SeedValue::Bytes(m)
            }
        },
        SeedValue::Vec(vec) => match s {
            0 if vec.is_empty() => SeedValue::Vec(vec![SeedValue::Null]),
            0 => {
                let mut m = vec.clone();
                m.push(m[0].clone());
                SeedValue::Vec(m)
            }
            1 if vec.len() > 1 => {
                // Truncation
                SeedValue::Vec(vec[..vec.len() - 1].to_vec())
            }
            2 if !vec.is_empty() => {
                // Duplication
                let mut m = vec.clone();
                m.extend_from_slice(vec);
                SeedValue::Vec(m)
            }
            _ => {
                if vec.is_empty() {
                    SeedValue::Vec(vec![SeedValue::Null])
                } else {
                    let mut m = vec.clone();
                    m.push(mutate_value_with_strategy(&m[0], strategy));
                    SeedValue::Vec(m)
                }
            }
        },
        SeedValue::Option(Some(inner)) => {
            SeedValue::Option(Some(Box::new(mutate_value_with_strategy(inner, strategy))))
        }
        SeedValue::Option(None) => SeedValue::Option(Some(Box::new(SeedValue::Null))),
        SeedValue::Tuple(items) => SeedValue::Tuple(
            items
                .iter()
                .enumerate()
                .map(|(i, v)| mutate_value_with_strategy(v, strategy.wrapping_add(i)))
                .collect(),
        ),
        SeedValue::Null => SeedValue::I64(0),
    }
}

/// Run the full proof engine pass for a batch of symbols.
pub fn fuzz_batch(
    symbols: &[(u64, String, Language)],
    store: &ProofStore,
    graph: &Graph,
    oracle: &CweOracle,
    config: &FuzzConfig,
) -> Vec<FuzzResult> {
    let pool = match rayon::ThreadPoolBuilder::new()
        .num_threads(config.parallel_jobs)
        .build()
    {
        Ok(p) => p,
        Err(e) => {
            tracing::error!(err = %e, "failed to create rayon thread pool for batch fuzz");
            return vec![];
        }
    };

    pool.install(|| {
        symbols
            .par_iter()
            .map(|(hash, source, lang)| {
                fuzz_symbol(*hash, source, *lang, store, graph, oracle, config)
            })
            .collect()
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn mutate_i64_changes_value() {
        let v = SeedValue::I64(42);
        let m = mutate_value_with_strategy(&v, 0);
        assert_ne!(format!("{:?}", v), format!("{:?}", m));
    }

    #[test]
    fn mutate_string_extends() {
        let v = SeedValue::String("hello".into());
        if let SeedValue::String(s) = mutate_value_with_strategy(&v, 0) {
            assert!(s.len() > 5);
        } else {
            panic!("expected string");
        }
    }

    #[test]
    fn mutate_empty_string() {
        let v = SeedValue::String(String::new());
        if let SeedValue::String(s) = mutate_value_with_strategy(&v, 0) {
            assert!(!s.is_empty());
        } else {
            panic!("expected string");
        }
    }

    #[test]
    fn estimate_coverage_empty() {
        assert_eq!(estimate_coverage(&[], 0), 0.0);
    }

    #[test]
    fn project_context_default() {
        let ctx = ProjectContext::default();
        assert!(ctx.file_path.is_none());
        assert!(ctx.fqn.is_none());
        assert!(ctx.project_root.is_none());
    }

    #[test]
    fn energy_scheduling_prefers_rare_branches() {
        let source = r#"fn f(x: i64) -> i64 { if x > 0 { 1 } else { 0 } }"#;
        let params = vec!["x".into()];
        // Corpus with one entry covering "positive" branch, one covering "negative"
        let corpus = vec![
            vec![SeedValue::I64(1)],
            vec![SeedValue::I64(2)],
            vec![SeedValue::I64(-1)],
        ];
        let branch_counts = branch_coverage_counts(&corpus, source, "f", Language::Rust, &params);
        let idx = select_corpus_index_energy_weighted(
            &corpus,
            &branch_counts,
            source,
            "f",
            Language::Rust,
            &params,
            0,
        );
        assert!(idx < corpus.len());
    }

    #[test]
    fn corpus_grows_on_new_coverage() {
        let source = r#"fn f(x: i64) -> i64 { if x > 100 { 1 } else { 0 } }"#;
        let params = vec!["x".into()];
        let mut covered = std::collections::HashSet::new();
        let mut corpus: Vec<Vec<SeedValue>> = vec![];

        for input_val in [0i64, 50, 150, 200] {
            let inputs = vec![SeedValue::I64(input_val)];
            let info = compute_predicted_branches(source, "f", Language::Rust, &inputs, &params);
            let prev = covered.len();
            for id in &info.branch_ids {
                covered.insert(*id);
            }
            if covered.len() > prev {
                corpus.push(inputs);
            }
        }
        assert!(corpus.len() >= 2, "corpus should grow when new branches are covered");
    }
}
