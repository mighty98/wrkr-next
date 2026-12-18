//! Semantic Mutation Engine — intent-based test adequacy analysis.
//!
//! Traditional mutation testing swaps operators (`+` → `-`) or constants
//! (`0` → `1`). This engine mutates the **intent** of code: swapping one
//! semantically close effect for another and checking whether the test suite
//! notices.
//!
//! Example: if a function returns `user.name`, a semantic mutant substitutes
//! `user.email` (semantically close per embeddings). If no test fails, the
//! test suite doesn't actually verify which field is returned — it has an
//! **unspecified behavior**.
//!
//! # How it works
//!
//! 1. For each behavior, embed its effects using a provided embedding function
//! 2. For each effect, generate semantically close alternatives by perturbing
//!    the effect description and re-embedding
//! 3. Check if any test source contains assertions that distinguish the
//!    original from the mutant
//! 4. Surviving mutants indicate behaviors the test suite doesn't truly verify

use crate::behavior::{Behavior, PathEffect};
use wrkr_parser::Language;
use std::collections::HashSet;

// ═══════════════════════════════════════════════════════════════════════════
// Public types
// ═══════════════════════════════════════════════════════════════════════════

/// A semantic mutation of a behavior's effect.
#[derive(Debug, Clone)]
pub struct SemanticMutant {
    pub behavior_id: u32,
    pub symbol_hash: u64,
    pub original_effect: String,
    pub mutated_effect: String,
    pub mutation_kind: SemanticMutationKind,
    pub semantic_distance: f32,
    pub surviving: bool,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum SemanticMutationKind {
    /// Swapped one field/property for a semantically close one.
    FieldSwap,
    /// Changed a callee to a semantically close alternative.
    CalleeSwap,
    /// Changed a return value to a semantically close one.
    ReturnSwap,
    /// Removed an effect entirely (deletion mutant).
    EffectDeletion,
}

#[derive(Debug, Clone)]
pub struct SemanticMutationConfig {
    pub max_mutants_per_behavior: usize,
    pub min_semantic_distance: f32,
    pub max_semantic_distance: f32,
}

impl Default for SemanticMutationConfig {
    fn default() -> Self {
        Self {
            max_mutants_per_behavior: 8,
            min_semantic_distance: 0.15,
            max_semantic_distance: 0.70,
        }
    }
}

/// Embedding function signature — caller provides the actual embedder.
pub type EmbedFn = dyn Fn(&str) -> Option<Vec<f32>> + Send + Sync;

// ═══════════════════════════════════════════════════════════════════════════
// Core analysis
// ═══════════════════════════════════════════════════════════════════════════

/// Generate semantic mutants for a set of behaviors and check survival.
pub fn generate_semantic_mutants(
    behaviors: &[Behavior],
    symbol_hash: u64,
    embed_fn: &EmbedFn,
    test_sources: &[&str],
    _lang: Language,
    config: &SemanticMutationConfig,
) -> Vec<SemanticMutant> {
    let test_tokens = collect_test_tokens(test_sources);
    let mut mutants = Vec::new();

    for behavior in behaviors {
        let mut behavior_mutants = 0;

        for effect in &behavior.effects {
            if behavior_mutants >= config.max_mutants_per_behavior {
                break;
            }

            let original_desc = effect_description(effect);
            if original_desc.is_empty() {
                continue;
            }

            let original_embedding = match embed_fn(&original_desc) {
                Some(e) => e,
                None => continue,
            };

            let candidates = generate_candidates(effect);

            for candidate in &candidates {
                if behavior_mutants >= config.max_mutants_per_behavior {
                    break;
                }

                let candidate_embedding = match embed_fn(&candidate.description) {
                    Some(e) => e,
                    None => continue,
                };

                let distance = cosine_distance(&original_embedding, &candidate_embedding);

                if distance < config.min_semantic_distance || distance > config.max_semantic_distance {
                    continue;
                }

                let surviving = !test_distinguishes(
                    &original_desc,
                    &candidate.description,
                    &test_tokens,
                );

                mutants.push(SemanticMutant {
                    behavior_id: behavior.id,
                    symbol_hash,
                    original_effect: original_desc.clone(),
                    mutated_effect: candidate.description.clone(),
                    mutation_kind: candidate.kind.clone(),
                    semantic_distance: distance,
                    surviving,
                });

                behavior_mutants += 1;
            }

            if behavior_mutants < config.max_mutants_per_behavior && !original_desc.is_empty() {
                let surviving = !test_tokens.iter().any(|t| original_desc.contains(t));
                mutants.push(SemanticMutant {
                    behavior_id: behavior.id,
                    symbol_hash,
                    original_effect: original_desc.clone(),
                    mutated_effect: format!("<deleted: {}>", original_desc),
                    mutation_kind: SemanticMutationKind::EffectDeletion,
                    semantic_distance: 1.0,
                    surviving,
                });
                behavior_mutants += 1;
            }
        }
    }

    mutants
}

/// Count surviving mutants.
pub fn surviving_count(mutants: &[SemanticMutant]) -> usize {
    mutants.iter().filter(|m| m.surviving).count()
}

// ═══════════════════════════════════════════════════════════════════════════
// Candidate generation
// ═══════════════════════════════════════════════════════════════════════════

struct MutantCandidate {
    description: String,
    kind: SemanticMutationKind,
}

fn generate_candidates(effect: &PathEffect) -> Vec<MutantCandidate> {
    match effect {
        PathEffect::Call { callee, arg_count, .. } => {
            generate_call_candidates(callee, *arg_count)
        }
        PathEffect::Return { value_desc, .. } => {
            generate_return_candidates(value_desc)
        }
        PathEffect::Assignment { target, .. } => {
            generate_assignment_candidates(target)
        }
        PathEffect::Throw { description, .. } => {
            vec![MutantCandidate {
                description: format!("return instead of {}", description),
                kind: SemanticMutationKind::ReturnSwap,
            }]
        }
    }
}

fn generate_call_candidates(callee: &str, _arg_count: usize) -> Vec<MutantCandidate> {
    let mut candidates = Vec::new();

    let parts: Vec<&str> = callee.rsplitn(2, '.').collect();
    if parts.len() == 2 {
        let obj = parts[1];
        let method = parts[0];

        let swaps: &[(&str, &[&str])] = &[
            ("get", &["post", "put", "delete", "patch"]),
            ("post", &["get", "put"]),
            ("put", &["post", "patch"]),
            ("delete", &["get"]),
            ("read", &["write", "append"]),
            ("write", &["read"]),
            ("find", &["findOne", "findAll", "findMany"]),
            ("save", &["update", "create", "upsert"]),
            ("insert", &["update", "upsert"]),
            ("update", &["insert", "save"]),
            ("push", &["unshift", "pop"]),
            ("pop", &["shift", "push"]),
            ("encode", &["decode"]),
            ("decode", &["encode"]),
            ("encrypt", &["decrypt"]),
            ("decrypt", &["encrypt"]),
            ("open", &["close"]),
            ("close", &["open"]),
            ("lock", &["unlock"]),
            ("unlock", &["lock"]),
            ("start", &["stop"]),
            ("stop", &["start"]),
            ("connect", &["disconnect"]),
            ("send", &["receive"]),
            ("name", &["email", "id", "username"]),
            ("email", &["name", "id", "phone"]),
            ("id", &["name", "email", "uuid"]),
        ];

        let lower = method.to_lowercase();
        for (trigger, alts) in swaps {
            if lower == *trigger {
                for alt in *alts {
                    candidates.push(MutantCandidate {
                        description: format!("{}.{}", obj, alt),
                        kind: SemanticMutationKind::CalleeSwap,
                    });
                }
                break;
            }
        }
    }

    if let Some(dot_pos) = callee.rfind('.') {
        let obj = &callee[..dot_pos];
        candidates.push(MutantCandidate {
            description: format!("{}.toString()", obj),
            kind: SemanticMutationKind::CalleeSwap,
        });
    }

    candidates
}

fn generate_return_candidates(value_desc: &str) -> Vec<MutantCandidate> {
    let mut candidates = Vec::new();

    if let Some(dot_pos) = value_desc.rfind('.') {
        let base = &value_desc[..dot_pos];
        let field = &value_desc[dot_pos + 1..];

        let field_swaps: &[(&str, &[&str])] = &[
            ("name", &["email", "id", "username", "label"]),
            ("email", &["name", "phone", "address"]),
            ("id", &["name", "uuid", "key"]),
            ("title", &["name", "label", "description"]),
            ("value", &["key", "label", "default"]),
            ("status", &["state", "code", "type"]),
            ("count", &["length", "size", "total"]),
            ("length", &["count", "size"]),
            ("message", &["error", "description", "text"]),
            ("data", &["body", "payload", "result"]),
            ("result", &["data", "output", "response"]),
            ("error", &["message", "reason", "cause"]),
            ("price", &["cost", "amount", "total"]),
            ("total", &["subtotal", "count", "sum"]),
        ];

        let field_lower = field.to_lowercase();
        for (trigger, alts) in field_swaps {
            if field_lower == *trigger {
                for alt in *alts {
                    candidates.push(MutantCandidate {
                        description: format!("{}.{}", base, alt),
                        kind: SemanticMutationKind::FieldSwap,
                    });
                }
                break;
            }
        }
    }

    let literal_swaps: &[(&str, &str)] = &[
        ("true", "false"),
        ("false", "true"),
        ("null", "undefined"),
        ("None", "\"\""),
        ("0", "1"),
        ("1", "0"),
        ("-1", "0"),
        ("200", "201"),
        ("201", "200"),
        ("400", "404"),
        ("404", "400"),
        ("500", "503"),
    ];

    let trimmed = value_desc.trim();
    for (from, to) in literal_swaps {
        if trimmed == *from {
            candidates.push(MutantCandidate {
                description: to.to_string(),
                kind: SemanticMutationKind::ReturnSwap,
            });
        }
    }

    candidates
}

fn generate_assignment_candidates(target: &str) -> Vec<MutantCandidate> {
    if let Some(dot_pos) = target.rfind('.') {
        let base = &target[..dot_pos];
        let field = &target[dot_pos + 1..];

        let swaps: &[(&str, &[&str])] = &[
            ("name", &["email", "id"]),
            ("status", &["state", "type"]),
            ("count", &["total", "length"]),
            ("enabled", &["disabled", "active"]),
            ("active", &["enabled", "visible"]),
        ];

        let lower = field.to_lowercase();
        for (trigger, alts) in swaps {
            if lower == *trigger {
                return alts.iter().map(|alt| MutantCandidate {
                    description: format!("{}.{}", base, alt),
                    kind: SemanticMutationKind::FieldSwap,
                }).collect();
            }
        }
    }
    Vec::new()
}

// ═══════════════════════════════════════════════════════════════════════════
// Test distinguishing
// ═══════════════════════════════════════════════════════════════════════════

fn collect_test_tokens(test_sources: &[&str]) -> HashSet<String> {
    let mut tokens = HashSet::new();
    for source in test_sources {
        for line in source.lines() {
            let trimmed = line.trim();
            if trimmed.contains("assert") || trimmed.contains("expect") || trimmed.contains("should") {
                for word in trimmed.split(|c: char| !c.is_alphanumeric() && c != '_') {
                    let w = word.trim();
                    if w.len() >= 3 {
                        tokens.insert(w.to_string());
                    }
                }
            }
        }
    }
    tokens
}

fn test_distinguishes(
    original: &str,
    mutant: &str,
    test_tokens: &HashSet<String>,
) -> bool {
    let orig_parts: HashSet<&str> = original
        .split(|c: char| !c.is_alphanumeric() && c != '_')
        .filter(|s| s.len() >= 3)
        .collect();

    let mutant_parts: HashSet<&str> = mutant
        .split(|c: char| !c.is_alphanumeric() && c != '_')
        .filter(|s| s.len() >= 3)
        .collect();

    let distinguishing: HashSet<&&str> = orig_parts.difference(&mutant_parts).collect();

    for token in &distinguishing {
        if test_tokens.contains(**token) {
            return true;
        }
    }

    false
}

fn effect_description(effect: &PathEffect) -> String {
    match effect {
        PathEffect::Call { callee, .. } => callee.clone(),
        PathEffect::Return { value_desc, .. } => format!("return {}", value_desc),
        PathEffect::Assignment { target, .. } => format!("assign {}", target),
        PathEffect::Throw { description, .. } => format!("throw {}", description),
    }
}

fn cosine_distance(a: &[f32], b: &[f32]) -> f32 {
    if a.len() != b.len() || a.is_empty() {
        return 1.0;
    }
    let mut dot = 0.0f64;
    let mut na = 0.0f64;
    let mut nb = 0.0f64;
    for (x, y) in a.iter().zip(b.iter()) {
        let xd = *x as f64;
        let yd = *y as f64;
        dot += xd * yd;
        na += xd * xd;
        nb += yd * yd;
    }
    let denom = na.sqrt() * nb.sqrt();
    if denom < 1e-12 {
        return 1.0;
    }
    let similarity = (dot / denom) as f32;
    (1.0 - similarity).clamp(0.0, 1.0)
}

// ═══════════════════════════════════════════════════════════════════════════
// Tests
// ═══════════════════════════════════════════════════════════════════════════

#[cfg(test)]
mod tests {
    use super::*;
    use crate::behavior::{BehaviorProofStatus, PathEffect};

    fn dummy_embed(_text: &str) -> Option<Vec<f32>> {
        Some(vec![1.0, 0.0, 0.0])
    }

    fn make_behavior(id: u32, effects: Vec<PathEffect>) -> Behavior {
        Behavior {
            id,
            path: vec![0],
            preconditions: vec![],
            effects,
            postconditions: vec![],
            proof_status: BehaviorProofStatus::Unproven,
            covering_tests: vec![],
        }
    }

    #[test]
    fn generates_call_mutants() {
        let candidates = generate_call_candidates("db.save", 1);
        assert!(!candidates.is_empty(), "should generate swaps for db.save");
        assert!(candidates.iter().any(|c| c.description.contains("update")));
    }

    #[test]
    fn generates_return_mutants() {
        let candidates = generate_return_candidates("user.name");
        assert!(!candidates.is_empty(), "should generate field swaps for user.name");
        assert!(candidates.iter().any(|c| c.description.contains("email")));
    }

    #[test]
    fn deletion_mutant_always_created() {
        let behaviors = vec![make_behavior(0, vec![
            PathEffect::Call { callee: "db.save".into(), arg_count: 1, span: (0, 10) },
        ])];

        let config = SemanticMutationConfig::default();
        let mutants = generate_semantic_mutants(
            &behaviors, 42, &dummy_embed, &[], Language::Python, &config,
        );

        assert!(mutants.iter().any(|m| m.mutation_kind == SemanticMutationKind::EffectDeletion),
            "should always create a deletion mutant");
    }

    #[test]
    fn test_token_collection() {
        let source = "assert user.name == 'Alice'\nexpect(result.count).toBe(5)";
        let tokens = collect_test_tokens(&[source]);
        assert!(tokens.contains("name"), "should extract 'name' from assertions");
        assert!(tokens.contains("count"), "should extract 'count' from expectations");
    }

    #[test]
    fn cosine_distance_same_vector() {
        let a = vec![1.0, 2.0, 3.0];
        assert!(cosine_distance(&a, &a) < 0.001);
    }

    #[test]
    fn cosine_distance_orthogonal() {
        let a = vec![1.0, 0.0];
        let b = vec![0.0, 1.0];
        assert!((cosine_distance(&a, &b) - 1.0).abs() < 0.001);
    }
}
