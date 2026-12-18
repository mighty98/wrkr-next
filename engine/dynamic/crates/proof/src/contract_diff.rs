//! Breaking change detection via contract diffing.
//!
//! Compares old vs new contracts for the same symbol to detect:
//! - **Removed** preconditions (callers may now pass invalid inputs)
//! - **Narrowed** ranges (callers that worked before may break)
//! - **Added** required preconditions (new constraints callers must satisfy)
//! - **Lost** postconditions (guarantees that callers depend on are gone)
//! - **Removed** symbols (deleted API)

use crate::contract::*;
use serde::{Deserialize, Serialize};
use std::collections::HashMap;

/// A single breaking change detected between old and new contracts.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ContractBreak {
    pub symbol_hash: u64,
    pub symbol_name: String,
    pub file_path: String,
    pub kind: BreakKind,
    pub severity: BreakSeverity,
    pub description: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub enum BreakKind {
    /// A postcondition was removed (e.g., function could now panic where it didn't before).
    PostconditionRemoved,
    /// A new precondition was added (callers must now satisfy a new constraint).
    PreconditionAdded,
    /// A parameter range was narrowed (callers passing previously-valid inputs may break).
    RangeNarrowed,
    /// A parameter range was widened (usually safe, but worth noting).
    RangeWidened,
    /// The entire symbol was removed.
    SymbolRemoved,
    /// A trust boundary was removed (potential security regression).
    TrustBoundaryRemoved,
    /// An effect was added (function now has side effects it didn't have before).
    EffectAdded,
    /// An effect was removed.
    EffectRemoved,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Serialize, Deserialize)]
pub enum BreakSeverity {
    Info,
    Warning,
    Breaking,
    Critical,
}

/// Diff old vs new contracts and produce a list of breaking changes.
pub fn diff_contracts(
    old: &[AnnotatedContract],
    new: &[AnnotatedContract],
) -> Vec<ContractBreak> {
    let old_map: HashMap<u64, &AnnotatedContract> =
        old.iter().map(|c| (c.symbol_hash, c)).collect();
    let new_map: HashMap<u64, &AnnotatedContract> =
        new.iter().map(|c| (c.symbol_hash, c)).collect();

    let mut breaks = Vec::new();

    // Detect removed symbols
    for (hash, old_c) in &old_map {
        if !new_map.contains_key(hash) {
            breaks.push(ContractBreak {
                symbol_hash: *hash,
                symbol_name: old_c.symbol_name.clone(),
                file_path: old_c.file_path.clone(),
                kind: BreakKind::SymbolRemoved,
                severity: BreakSeverity::Breaking,
                description: format!("Symbol '{}' was removed", old_c.symbol_name),
            });
        }
    }

    // Diff contracts that exist in both old and new
    for (hash, new_c) in &new_map {
        let Some(old_c) = old_map.get(hash) else { continue };
        diff_single_contract(old_c, new_c, &mut breaks);
    }

    breaks.sort_by(|a, b| b.severity.cmp(&a.severity));
    breaks
}

fn diff_single_contract(
    old: &AnnotatedContract,
    new: &AnnotatedContract,
    breaks: &mut Vec<ContractBreak>,
) {
    let hash = old.symbol_hash;
    let name = &old.symbol_name;
    let file = &new.file_path;

    // Check removed postconditions
    let old_post_keys: Vec<String> = old.postconditions.iter().map(|p| post_key(&p.condition)).collect();
    let new_post_keys: Vec<String> = new.postconditions.iter().map(|p| post_key(&p.condition)).collect();

    for (i, key) in old_post_keys.iter().enumerate() {
        if !new_post_keys.contains(key) {
            breaks.push(ContractBreak {
                symbol_hash: hash,
                symbol_name: name.clone(),
                file_path: file.clone(),
                kind: BreakKind::PostconditionRemoved,
                severity: BreakSeverity::Breaking,
                description: format!(
                    "'{}' lost postcondition: {:?}",
                    name, old.postconditions[i].condition
                ),
            });
        }
    }

    // Check added preconditions
    let old_pre_keys: Vec<String> = old.preconditions.iter().map(|p| pre_key(&p.condition)).collect();
    let new_pre_keys: Vec<String> = new.preconditions.iter().map(|p| pre_key(&p.condition)).collect();

    for (i, key) in new_pre_keys.iter().enumerate() {
        if !old_pre_keys.contains(key) {
            breaks.push(ContractBreak {
                symbol_hash: hash,
                symbol_name: name.clone(),
                file_path: file.clone(),
                kind: BreakKind::PreconditionAdded,
                severity: BreakSeverity::Warning,
                description: format!(
                    "'{}' has new precondition: {:?}",
                    name, new.preconditions[i].condition
                ),
            });
        }
    }

    // Check narrowed/widened ranges
    for new_pre in &new.preconditions {
        if let Precondition::ParamRange { param, min: new_min, max: new_max } = &new_pre.condition {
            for old_pre in &old.preconditions {
                if let Precondition::ParamRange { param: old_param, min: old_min, max: old_max } = &old_pre.condition {
                    if param == old_param {
                        if new_min > old_min || new_max < old_max {
                            breaks.push(ContractBreak {
                                symbol_hash: hash,
                                symbol_name: name.clone(),
                                file_path: file.clone(),
                                kind: BreakKind::RangeNarrowed,
                                severity: BreakSeverity::Warning,
                                description: format!(
                                    "'{}' param '{}' range narrowed: [{}, {}] -> [{}, {}]",
                                    name, param, old_min, old_max, new_min, new_max
                                ),
                            });
                        } else if new_min < old_min || new_max > old_max {
                            breaks.push(ContractBreak {
                                symbol_hash: hash,
                                symbol_name: name.clone(),
                                file_path: file.clone(),
                                kind: BreakKind::RangeWidened,
                                severity: BreakSeverity::Info,
                                description: format!(
                                    "'{}' param '{}' range widened: [{}, {}] -> [{}, {}]",
                                    name, param, old_min, old_max, new_min, new_max
                                ),
                            });
                        }
                    }
                }
            }
        }
    }

    // Check removed trust boundaries
    for old_tb in &old.trust_boundaries {
        if !new.trust_boundaries.contains(old_tb) {
            breaks.push(ContractBreak {
                symbol_hash: hash,
                symbol_name: name.clone(),
                file_path: file.clone(),
                kind: BreakKind::TrustBoundaryRemoved,
                severity: BreakSeverity::Critical,
                description: format!(
                    "'{}' lost trust boundary: {:?}",
                    name, old_tb
                ),
            });
        }
    }

    // Check added/removed effects
    let old_eff_keys: Vec<String> = old.effects.iter().map(|e| eff_key(&e.effect)).collect();
    let new_eff_keys: Vec<String> = new.effects.iter().map(|e| eff_key(&e.effect)).collect();

    for (i, key) in new_eff_keys.iter().enumerate() {
        if !old_eff_keys.contains(key) {
            breaks.push(ContractBreak {
                symbol_hash: hash,
                symbol_name: name.clone(),
                file_path: file.clone(),
                kind: BreakKind::EffectAdded,
                severity: BreakSeverity::Warning,
                description: format!(
                    "'{}' gained new effect: {:?}",
                    name, new.effects[i].effect
                ),
            });
        }
    }

    for (i, key) in old_eff_keys.iter().enumerate() {
        if !new_eff_keys.contains(key) {
            breaks.push(ContractBreak {
                symbol_hash: hash,
                symbol_name: name.clone(),
                file_path: file.clone(),
                kind: BreakKind::EffectRemoved,
                severity: BreakSeverity::Info,
                description: format!(
                    "'{}' lost effect: {:?}",
                    name, old.effects[i].effect
                ),
            });
        }
    }
}

fn pre_key(p: &Precondition) -> String {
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

fn post_key(p: &Postcondition) -> String {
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

fn eff_key(e: &Effect) -> String {
    match e {
        Effect::DatabaseWrite { operation, .. } => format!("db_write:{}", operation),
        Effect::DatabaseRead { .. } => "db_read".into(),
        Effect::NetworkCall { callee } => format!("net:{}", callee),
        Effect::FileWrite { .. } => "file_write".into(),
        Effect::FileRead { .. } => "file_read".into(),
        Effect::MutatesParam { param } => format!("mutates:{}", param),
        Effect::Logging => "logging".into(),
        Effect::ExternalNotification { callee } => format!("notify:{}", callee),
        Effect::AcquiresLock { resource } => format!("acquires_lock:{}", resource),
        Effect::ReleasesLock { resource } => format!("releases_lock:{}", resource),
        Effect::OpensResource { kind, variable } => format!("opens_resource:{}:{}", kind, variable),
        Effect::ClosesResource { kind, variable } => format!("closes_resource:{}:{}", kind, variable),
        Effect::SpawnsTask { description } => format!("spawns_task:{}", description),
        Effect::StateTransition { object, from, to } => format!("state_transition:{}:{}:{}", object, from, to),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn make(hash: u64, name: &str) -> AnnotatedContract {
        AnnotatedContract {
            symbol_hash: hash,
            symbol_name: name.into(),
            file_path: "src/lib.rs".into(),
            preconditions: vec![
                AnnotatedPrecondition {
                    condition: Precondition::ParamRange { param: "x".into(), min: 0, max: 100 },
                    source: ContractSource::Cfg { line: 1 },
                    confidence: ContractConfidence::Medium,
                },
            ],
            postconditions: vec![
                AnnotatedPostcondition {
                    condition: Postcondition::NeverPanics,
                    source: ContractSource::Trace { observations: 100 },
                    confidence: ContractConfidence::High,
                },
            ],
            effects: vec![],
            trust_boundaries: vec![],
            status: ContractStatus::Inferred,
            source_hash: [0; 32],
        }
    }

    #[test]
    fn detects_removed_symbol() {
        let old = vec![make(1, "foo")];
        let new = vec![];
        let breaks = diff_contracts(&old, &new);
        assert_eq!(breaks.len(), 1);
        assert_eq!(breaks[0].kind, BreakKind::SymbolRemoved);
    }

    #[test]
    fn detects_removed_postcondition() {
        let old = vec![make(1, "foo")];
        let mut new_c = make(1, "foo");
        new_c.postconditions.clear();
        let new = vec![new_c];
        let breaks = diff_contracts(&old, &new);
        assert!(breaks.iter().any(|b| b.kind == BreakKind::PostconditionRemoved));
    }

    #[test]
    fn detects_narrowed_range() {
        let old = vec![make(1, "foo")];
        let mut new_c = make(1, "foo");
        new_c.preconditions[0] = AnnotatedPrecondition {
            condition: Precondition::ParamRange { param: "x".into(), min: 10, max: 90 },
            source: ContractSource::Cfg { line: 1 },
            confidence: ContractConfidence::Medium,
        };
        let new = vec![new_c];
        let breaks = diff_contracts(&old, &new);
        assert!(breaks.iter().any(|b| b.kind == BreakKind::RangeNarrowed));
    }

    #[test]
    fn detects_added_precondition() {
        let old = vec![make(1, "foo")];
        let mut new_c = make(1, "foo");
        new_c.preconditions.push(AnnotatedPrecondition {
            condition: Precondition::ParamNonNull { param: "y".into() },
            source: ContractSource::Cfg { line: 5 },
            confidence: ContractConfidence::Medium,
        });
        let new = vec![new_c];
        let breaks = diff_contracts(&old, &new);
        assert!(breaks.iter().any(|b| b.kind == BreakKind::PreconditionAdded));
    }

    #[test]
    fn no_breaks_when_identical() {
        let old = vec![make(1, "foo")];
        let new = vec![make(1, "foo")];
        let breaks = diff_contracts(&old, &new);
        assert!(breaks.is_empty(), "identical contracts should have no breaks: {:?}", breaks);
    }

    #[test]
    fn detects_removed_trust_boundary() {
        let mut old_c = make(1, "handler");
        old_c.trust_boundaries.push(TrustBoundary::UserInput { params: vec!["body".into()] });
        let new_c = make(1, "handler");
        let breaks = diff_contracts(&[old_c], &[new_c]);
        assert!(breaks.iter().any(|b| b.kind == BreakKind::TrustBoundaryRemoved));
        assert!(breaks.iter().any(|b| b.severity == BreakSeverity::Critical));
    }
}
