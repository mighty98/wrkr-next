//! Cross-function contract propagation.
//!
//! Walks the call graph to propagate contracts between callers and callees:
//! - **Forward propagation:** Callee postconditions flow to callers (e.g. if `A` has ReturnNonNull,
//!   and `B` calls `x = A()`, then `B` knows `x != null` — CalleeReturnsNonNull).
//! - **Backward propagation:** Callee preconditions bubble up to callers (if `B` requires `x > 0`,
//!   and `A` calls `B(y)`, then `A` inherits obligation to ensure `y > 0` before the call).
//! - Effects compose transitively (if `B` writes to DB, `A` calling `B` also has DB write effect).
//! - Trust boundary violations are flagged at the call site, not the callee.

use crate::cfg;
use crate::contract::{
    AnnotatedContract, AnnotatedEffect, AnnotatedPostcondition, AnnotatedPrecondition,
    ContractConfidence, ContractSource, Postcondition, Precondition, TrustBoundary,
};
use crate::contract_store::ContractStore;
use wrkr_core::graph::Graph;
use wrkr_core::symbol::Kind;
use wrkr_parser::Language;
use std::collections::{HashMap, HashSet};
use std::path::Path;
use tracing::info;

/// Map callee param name to caller's argument name at the call site.
/// Searches for `callee_name(` in caller_source, parses arguments (respecting nested parens),
/// and returns the argument at the position corresponding to param_name in callee_params.
fn map_callee_param_to_caller_arg(
    caller_source: &str,
    callee_name: &str,
    callee_params: &[String],
    param_name: &str,
) -> Option<String> {
    let param_index = callee_params.iter().position(|p| p == param_name)?;
    let search = format!("{}(", callee_name);
    let mut search_start = 0;
    while let Some(idx) = caller_source[search_start..].find(&search) {
        let call_start = search_start + idx + search.len();
        let args_str = parse_args_until_matching_paren(&caller_source[call_start..])?;
        let args = split_args_respecting_nesting(&args_str);
        let arg = args.get(param_index)?;
        let identifier = extract_leading_identifier(arg);
        if !identifier.is_empty() {
            return Some(identifier);
        }
        search_start = call_start + args_str.len() + 1;
    }
    None
}

/// Parse content after `(` until the matching `)` (respecting nested parens).
fn parse_args_until_matching_paren(s: &str) -> Option<&str> {
    let mut depth: i32 = 1;
    for (j, c) in s.chars().enumerate() {
        match c {
            '(' => depth += 1,
            ')' => {
                depth -= 1;
                if depth == 0 {
                    return Some(&s[..j]);
                }
            }
            _ => {}
        }
    }
    None
}

/// Split comma-separated arguments, respecting nested (), [], {}.
fn split_args_respecting_nesting(s: &str) -> Vec<String> {
    let mut args = Vec::new();
    let mut current = String::new();
    let mut depth: i32 = 0;
    let mut in_str: Option<char> = None;
    for c in s.chars() {
        if in_str.is_some() {
            if Some(c) == in_str {
                in_str = None;
            }
            current.push(c);
            continue;
        }
        match c {
            '"' | '\'' => {
                in_str = Some(c);
                current.push(c);
            }
            '(' | '[' | '{' => {
                depth += 1;
                current.push(c);
            }
            ')' | ']' | '}' => {
                depth = depth.saturating_sub(1);
                current.push(c);
            }
            ',' if depth == 0 => {
                args.push(current.trim().to_string());
                current.clear();
            }
            _ => current.push(c),
        }
    }
    if !current.is_empty() {
        args.push(current.trim().to_string());
    }
    args
}

/// Extract the leading identifier from an argument (e.g. "my_arg" from "my_arg", "obj.field" -> "obj").
fn extract_leading_identifier(arg: &str) -> String {
    let arg = arg.trim();
    let mut end = 0;
    for (i, c) in arg.chars().enumerate() {
        if c.is_alphanumeric() || c == '_' {
            end = i + 1;
        } else if i == 0 {
            return String::new();
        } else {
            break;
        }
    }
    arg[..end.min(arg.len())].to_string()
}

/// Get callee's param names from its source.
fn get_callee_param_names(callee_source: &str, lang: Language) -> Vec<String> {
    if let Some(cfg) = cfg::build_cfg(callee_source, lang) {
        return cfg.params;
    }
    if lang == Language::Python {
        for line in callee_source.lines() {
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
    Vec::new()
}

/// Result of a propagation pass.
#[derive(Debug, Clone, Default)]
pub struct PropagationResult {
    pub preconditions_propagated: usize,
    pub postconditions_propagated: usize,
    pub effects_propagated: usize,
    pub trust_violations_found: usize,
    pub symbols_updated: usize,
}

/// Propagate contracts across the call graph.
///
/// For each function `A` that calls `B`:
/// 1. If `B` has `ParamNonNull(x)` and `A` passes its own param `p` to `B.x`,
///    then `A` inherits `ParamNonNull(p)` (unless `A` already guards it).
/// 2. If `B` has `DatabaseWrite` effect, `A` inherits it.
/// 3. If `B` requires sanitized input via `TrustBoundary` and `A` passes
///    unsanitized user input, that's a cross-function trust violation.
pub fn propagate_contracts(
    graph: &Graph,
    contract_store: &ContractStore,
) -> PropagationResult {
    let all_symbols = graph.all_symbols();
    let mut result = PropagationResult::default();

    // Build callee contract lookup
    let contracts: HashMap<u64, AnnotatedContract> = contract_store
        .all()
        .into_iter()
        .map(|c| (c.symbol_hash, c))
        .collect();

    // Collect propagated data per symbol
    let mut propagated_pres: HashMap<u64, Vec<AnnotatedPrecondition>> = HashMap::new();
    let mut propagated_posts: HashMap<u64, Vec<AnnotatedPostcondition>> = HashMap::new();
    let mut propagated_effects: HashMap<u64, Vec<AnnotatedEffect>> = HashMap::new();
    let mut trust_violations: HashMap<u64, Vec<TrustBoundary>> = HashMap::new();

    for sym in &all_symbols {
        if !matches!(sym.kind, Kind::Function | Kind::Method) {
            continue;
        }

        let caller_hash = sym.hash;
        let caller_contract = contracts.get(&caller_hash);

        // Existing precondition params (avoid duplicating)
        let existing_pre_params: HashSet<String> = caller_contract
            .map(|c| {
                c.preconditions
                    .iter()
                    .filter_map(|p| match &p.condition {
                        Precondition::ParamNonNull { param } => Some(param.clone()),
                        Precondition::ParamNonEmpty { param } => Some(param.clone()),
                        Precondition::ParamRange { param, .. } => Some(param.clone()),
                        Precondition::ParamMaxLength { param, .. } => Some(param.clone()),
                        _ => None,
                    })
                    .collect()
            })
            .unwrap_or_default();

        // Existing effects
        let existing_effects: HashSet<String> = caller_contract
            .map(|c| {
                c.effects
                    .iter()
                    .map(|e| format!("{:?}", e.effect))
                    .collect()
            })
            .unwrap_or_default();

        // Existing postconditions (for forward propagation dedup)
        let existing_callee_returns: HashSet<String> = caller_contract
            .map(|c| {
                c.postconditions
                    .iter()
                    .filter_map(|p| match &p.condition {
                        Postcondition::CalleeReturnsNonNull { callee } => Some(callee.clone()),
                        _ => None,
                    })
                    .collect()
            })
            .unwrap_or_default();

        // caller source for param mapping
        let caller_source = sym.source();
        let caller_file = graph.file_path(sym.file_id).unwrap_or_default();
        let lang = Language::from_path(Path::new(&caller_file)).unwrap_or(Language::Rust);

        // Walk callees
        for callee_hash in sym.deps() {
            let callee_contract = match contracts.get(&callee_hash) {
                Some(c) => c,
                None => continue,
            };

            // Forward propagation: if callee has ReturnNonNull, caller knows the return is non-null.
            for ap in &callee_contract.postconditions {
                if matches!(ap.condition, Postcondition::ReturnNonNull)
                    && !existing_callee_returns.contains(&callee_contract.symbol_name)
                {
                    propagated_posts
                        .entry(caller_hash)
                        .or_default()
                        .push(AnnotatedPostcondition {
                            condition: Postcondition::CalleeReturnsNonNull {
                                callee: callee_contract.symbol_name.clone(),
                            },
                            source: ContractSource::Graph,
                            confidence: ContractConfidence::Medium,
                        });
                    result.postconditions_propagated += 1;
                }
            }

            // Backward propagation: if callee requires non-null on param,
            // map callee param to caller arg and propagate with caller's param name.
            let callee_sym = graph.get(callee_hash);
            let callee_params: Vec<String> = callee_sym
                .map(|c| get_callee_param_names(&c.source(), lang))
                .unwrap_or_default();

            for ap in &callee_contract.preconditions {
                match &ap.condition {
                    Precondition::ParamNonNull { param }
                    | Precondition::ParamNonEmpty { param }
                    | Precondition::ParamRange { param, .. }
                    | Precondition::ParamMaxLength { param, .. } => {
                        let Some(caller_param) = map_callee_param_to_caller_arg(
                            &caller_source,
                            &callee_contract.symbol_name,
                            &callee_params,
                            param,
                        ) else {
                            continue;
                        };

                        if !existing_pre_params.contains(&caller_param) {
                            let mapped_condition = match &ap.condition {
                                Precondition::ParamNonNull { .. } => {
                                    Precondition::ParamNonNull { param: caller_param }
                                }
                                Precondition::ParamNonEmpty { .. } => {
                                    Precondition::ParamNonEmpty { param: caller_param }
                                }
                                Precondition::ParamRange { min, max, .. } => {
                                    Precondition::ParamRange {
                                        param: caller_param,
                                        min: *min,
                                        max: *max,
                                    }
                                }
                                Precondition::ParamMaxLength { max, .. } => {
                                    Precondition::ParamMaxLength {
                                        param: caller_param,
                                        max: *max,
                                    }
                                }
                                _ => continue,
                            };
                            propagated_pres
                                .entry(caller_hash)
                                .or_default()
                                .push(AnnotatedPrecondition {
                                    condition: mapped_condition,
                                    source: ContractSource::Graph,
                                    confidence: ContractConfidence::Medium,
                                });
                            result.preconditions_propagated += 1;
                        }
                    }
                    Precondition::RequiresAuth => {
                        propagated_pres
                            .entry(caller_hash)
                            .or_default()
                            .push(AnnotatedPrecondition {
                                condition: Precondition::RequiresAuth,
                                source: ContractSource::Graph,
                                confidence: ContractConfidence::Medium,
                            });
                        result.preconditions_propagated += 1;
                    }
                    _ => {}
                }
            }

            // Propagate effects transitively
            for ae in &callee_contract.effects {
                let key = format!("{:?}", ae.effect);
                if !existing_effects.contains(&key) {
                    propagated_effects
                        .entry(caller_hash)
                        .or_default()
                        .push(AnnotatedEffect {
                            effect: ae.effect.clone(),
                            source: ContractSource::Graph,
                            confidence: ContractConfidence::Medium,
                        });
                    result.effects_propagated += 1;
                }
            }

            // Detect trust boundary violations:
            // If callee has ParamSanitized requirement and caller has UserInput trust boundary,
            // the caller might be passing unsanitized input.
            let caller_has_user_input = caller_contract
                .map(|c| {
                    c.trust_boundaries.iter().any(|tb| {
                        matches!(tb, TrustBoundary::UserInput { .. })
                    })
                })
                .unwrap_or(false);

            if caller_has_user_input {
                let callee_needs_sanitization = callee_contract.preconditions.iter().any(|p| {
                    matches!(p.condition, Precondition::ParamSanitized { .. })
                });

                if callee_needs_sanitization {
                    trust_violations
                        .entry(caller_hash)
                        .or_default()
                        .push(TrustBoundary::UserInput {
                            params: vec![callee_contract.symbol_name.clone()],
                        });
                    result.trust_violations_found += 1;
                }
            }
        }
    }

    // Apply propagated data
    let mut updated = HashSet::new();

    for (hash, new_pres) in propagated_pres {
        if new_pres.is_empty() {
            continue;
        }
        if let Some(mut contract) = contract_store.get(hash) {
            // Deduplicate
            let existing: HashSet<String> = contract
                .preconditions
                .iter()
                .map(|p| format!("{:?}", p.condition))
                .collect();
            for p in new_pres {
                let key = format!("{:?}", p.condition);
                if !existing.contains(&key) {
                    contract.preconditions.push(p);
                }
            }
            contract_store.upsert(contract);
            updated.insert(hash);
        }
    }

    for (hash, new_posts) in propagated_posts {
        if new_posts.is_empty() {
            continue;
        }
        if let Some(mut contract) = contract_store.get(hash) {
            let existing: HashSet<String> = contract
                .postconditions
                .iter()
                .map(|p| format!("{:?}", p.condition))
                .collect();
            for p in new_posts {
                let key = format!("{:?}", p.condition);
                if !existing.contains(&key) {
                    contract.postconditions.push(p);
                }
            }
            contract_store.upsert(contract);
            updated.insert(hash);
        }
    }

    for (hash, new_effects) in propagated_effects {
        if new_effects.is_empty() {
            continue;
        }
        if let Some(mut contract) = contract_store.get(hash) {
            let existing: HashSet<String> = contract
                .effects
                .iter()
                .map(|e| format!("{:?}", e.effect))
                .collect();
            for e in new_effects {
                let key = format!("{:?}", e.effect);
                if !existing.contains(&key) {
                    contract.effects.push(e);
                }
            }
            contract_store.upsert(contract);
            updated.insert(hash);
        }
    }

    for (hash, violations) in trust_violations {
        if violations.is_empty() {
            continue;
        }
        if let Some(mut contract) = contract_store.get(hash) {
            for tb in violations {
                if !contract.trust_boundaries.contains(&tb) {
                    contract.trust_boundaries.push(tb);
                }
            }
            contract_store.upsert(contract);
            updated.insert(hash);
        }
    }

    result.symbols_updated = updated.len();

    if result.preconditions_propagated > 0
        || result.postconditions_propagated > 0
        || result.effects_propagated > 0
        || result.trust_violations_found > 0
    {
        info!(
            pres = result.preconditions_propagated,
            posts = result.postconditions_propagated,
            effects = result.effects_propagated,
            trust_violations = result.trust_violations_found,
            updated = result.symbols_updated,
            "contract propagation complete"
        );
    }

    result
}

/// Deep propagation: iterates forward and backward propagation until fixpoint.
/// Builds a call graph from the symbol graph and runs until no new contracts are discovered.
pub fn propagate_contracts_deep(
    graph: &Graph,
    contract_store: &ContractStore,
) -> PropagationResult {
    let mut total = PropagationResult::default();
    let mut prev_updated = usize::MAX;

    while prev_updated > 0 {
        let result = propagate_contracts(graph, contract_store);
        total.preconditions_propagated += result.preconditions_propagated;
        total.postconditions_propagated += result.postconditions_propagated;
        total.effects_propagated += result.effects_propagated;
        total.trust_violations_found += result.trust_violations_found;
        total.symbols_updated = total.symbols_updated.saturating_add(result.symbols_updated);

        let newly_discovered = result.preconditions_propagated
            + result.postconditions_propagated
            + result.effects_propagated;
        prev_updated = newly_discovered;

        if prev_updated == 0 {
            break;
        }
    }

    total
}
