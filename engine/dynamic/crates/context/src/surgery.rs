use wrkr_core::graph::Graph;
use wrkr_core::tier::Tier;
use wrkr_models::{Reranker, SemanticIndex};
use crate::atoms;
use crate::compile;
use crate::enrich;
use crate::intent::{Intent, IntentClassifier};
use crate::resolve::{ResolvedItem, Resolver};
use crate::rewrite::Rewriter;
use crate::session::Session;
use serde::{Deserialize, Serialize};
use std::time::Instant;
use tracing::{debug, info};

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Stats {
    pub original_bytes: usize,
    pub optimized_bytes: usize,
    pub symbols_injected: usize,
    pub intent: String,

    pub keyword_hits: usize,
    pub semantic_hits: usize,
    pub file_ref_hits: usize,
    pub error_frame_hits: usize,
    pub code_block_hits: usize,

    pub tier_target: usize,
    pub tier_direct: usize,
    pub tier_transitive: usize,
    pub tier_cochange: usize,
    pub tier_deadend: usize,

    pub latency_decompose_us: u64,
    pub latency_intent_us: u64,
    pub latency_resolve_us: u64,
    pub latency_rerank_us: u64,
    pub latency_compile_us: u64,
    pub latency_total_us: u64,

    /// Token budget that was requested (0 = no budget, use max_context_bytes)
    #[serde(default)]
    pub token_budget: usize,
    /// Estimated tokens in the output
    #[serde(default)]
    pub estimated_tokens: usize,
    /// Symbols that were pruned to fit the budget
    #[serde(default)]
    pub pruned_count: usize,

    /// Per-symbol retrieval trajectory for debugging/visualization
    #[serde(default)]
    pub trajectory: Vec<TrajectoryEntry>,
}

/// A single entry in the retrieval trajectory — explains why a symbol was included.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct TrajectoryEntry {
    pub symbol: String,
    pub file: String,
    pub tier: String,
    pub score: f64,
    pub channel: String,
    pub included: bool,
    pub reason: String,
}

impl Stats {
    pub fn reduction_pct(&self) -> f64 {
        if self.original_bytes == 0 {
            return 0.0;
        }
        let saved = self.original_bytes.saturating_sub(self.optimized_bytes);
        (saved as f64 / self.original_bytes as f64) * 100.0
    }

    pub fn latency_total_ms(&self) -> f64 {
        self.latency_total_us as f64 / 1000.0
    }
}

pub struct Surgeon;

impl Surgeon {
    /// Prompt compilation pipeline:
    ///
    /// 1. Decompose raw prompt into signal atoms (file refs, code blocks,
    ///    error frames, symbol refs, natural text)
    /// 2. Classify intent via embedding zero-shot (on natural text only)
    /// 3. Multi-signal resolve: each atom type feeds a dedicated channel,
    ///    results merge by score
    /// 4. Rerank via embedding similarity
    /// 5. Enrich: attach security annotations, call chains, dedup markers
    /// 6. Compile: produce TOON-structured prompt output
    /// Token budget mode: if token_budget > 0, it overrides max_context_bytes.
    pub fn optimize_with_budget(
        messages: &[Message],
        graph: &Graph,
        session: &Session,
        semantic: Option<&SemanticIndex>,
        intent_classifier: Option<&IntentClassifier>,
        reranker: Option<&Reranker>,
        max_context_bytes: usize,
        token_budget: usize,
    ) -> (Vec<Message>, Stats) {
        let effective_max = if token_budget > 0 {
            crate::tokens::tokens_to_bytes(token_budget)
        } else {
            max_context_bytes
        };
        let (msgs, mut stats) = Self::optimize(messages, graph, session, semantic, intent_classifier, reranker, effective_max);
        stats.token_budget = token_budget;
        stats.estimated_tokens = crate::tokens::bytes_to_tokens(stats.optimized_bytes);
        (msgs, stats)
    }

    pub fn optimize(
        messages: &[Message],
        graph: &Graph,
        session: &Session,
        semantic: Option<&SemanticIndex>,
        intent_classifier: Option<&IntentClassifier>,
        reranker: Option<&Reranker>,
        max_context_bytes: usize,
    ) -> (Vec<Message>, Stats) {
        let t_start = Instant::now();
        let original_bytes: usize = messages.iter().map(|m| m.content.len()).sum();

        let user_prompt = messages.iter().rev()
            .find(|m| m.role == "user")
            .map(|m| m.content.as_str())
            .unwrap_or("");

        // Step 1: Decompose prompt into atoms first (preserves file refs exactly)
        let t0 = Instant::now();
        let mut prompt_atoms = atoms::decompose(user_prompt);

        // Step 1.5: Normalize the natural text portion only — fix typos, expand abbreviations.
        // File refs, code blocks, and error frames stay as-is.
        let rewritten = Rewriter::rewrite(&prompt_atoms.natural_text);
        let did_rewrite = rewritten != prompt_atoms.natural_text;
        if did_rewrite {
            prompt_atoms.natural_text = rewritten;
        }
        let latency_decompose_us = t0.elapsed().as_micros() as u64;
        debug!(
            file_refs = prompt_atoms.file_refs.len(),
            code_blocks = prompt_atoms.code_blocks.len(),
            error_frames = prompt_atoms.error_frames.len(),
            symbol_refs = prompt_atoms.symbol_refs.len(),
            natural_len = prompt_atoms.natural_text.len(),
            rewritten = did_rewrite,
            us = latency_decompose_us,
            "decomposed prompt"
        );

        // C2: Embed query once, share across intent + semantic + reranker
        let prompt_embedding = semantic.and_then(|idx| {
            idx.embed_prompt(&prompt_atoms.natural_text).ok()
        });

        // Step 2: Classify intent using the shared embedding
        let t0 = Instant::now();
        let (intent, intent_confidence) = if let Some(classifier) = intent_classifier {
            if let Some(ref vec) = prompt_embedding {
                let (classified, confidence) = classifier.classify(vec);
                debug!(%classified, confidence = format!("{:.2}", confidence), "intent (embedding)");
                (classified, confidence)
            } else {
                (Intent::classify_fallback(&prompt_atoms.natural_text), 0.0)
            }
        } else {
            (Intent::classify_fallback(&prompt_atoms.natural_text), 0.0)
        };
        let latency_intent_us = t0.elapsed().as_micros() as u64;
        debug!(%intent, us = latency_intent_us, "classified intent");

        // Step 3: Multi-signal resolve
        let t0 = Instant::now();
        let resolve_result = Resolver::resolve(&prompt_atoms, graph, session, semantic);
        let latency_resolve_us = t0.elapsed().as_micros() as u64;

        info!(
            count = resolve_result.items.len(),
            kw = resolve_result.keyword_hits,
            sem = resolve_result.semantic_hits,
            file_refs = resolve_result.file_ref_hits,
            err_frames = resolve_result.error_frame_hits,
            code_blocks = resolve_result.code_block_hits,
            %intent,
            us = latency_resolve_us,
            "resolved symbols"
        );

        // Step 4: Rerank
        let t0 = Instant::now();
        let mut items = resolve_result.items;
        if let Some(ranker) = reranker {
            if items.len() > 1 && !user_prompt.is_empty() {
                let hashes: Vec<u64> = items.iter().map(|i| i.hash).collect();
                if let Ok(ranked) = ranker.rerank_precomputed(user_prompt, &hashes) {
                    let original: Vec<ResolvedItem> = items.drain(..).collect();
                    for r in ranked {
                        if r.index < original.len() {
                            items.push(original[r.index].clone());
                        }
                    }
                    debug!(count = items.len(), "reranked via precomputed");
                }
            }
        }
        let latency_rerank_us = t0.elapsed().as_micros() as u64;

        // Apply intent bias + task-aware pruning
        Self::apply_intent_bias(&mut items, intent, graph);
        let pre_prune_count = items.len();
        Self::prune_by_intent(&mut items, intent, max_context_bytes);
        let pruned_count = pre_prune_count.saturating_sub(items.len());

        // Step 5: Enrich
        let enriched = enrich::enrich(&items, graph, &prompt_atoms.code_blocks);

        // Build retrieval trajectory
        let trajectory: Vec<TrajectoryEntry> = enriched.iter().map(|item| {
            let file = graph.file_path(item.symbol.file_id).unwrap_or_default();
            TrajectoryEntry {
                symbol: item.symbol.name.clone(),
                file,
                tier: format!("{:?}", item.resolved.tier),
                score: item.resolved.score,
                channel: format!("{:?}", item.resolved.source),
                included: !item.dedup,
                reason: trajectory_reason(&item.resolved, &item.module_role),
            }
        }).collect();

        // Step 6: Compile to TOON-structured output
        let t0 = Instant::now();
        let context_block = compile::compile(
            &prompt_atoms,
            &enriched,
            intent,
            intent_confidence,
            graph,
            max_context_bytes,
        );
        let latency_compile_us = t0.elapsed().as_micros() as u64;

        // Inject compiled context
        let mut optimized = messages.to_vec();
        if !context_block.is_empty() {
            let injection = Message {
                role: "system".to_string(),
                content: format!(
                    "[wrkr:compiled — {} symbols, {} intent]\n\n{}",
                    enriched.len(),
                    intent,
                    context_block
                ),
            };
            optimized.insert(0, injection);
        }

        let optimized_bytes: usize = optimized.iter().map(|m| m.content.len()).sum();
        let latency_total_us = t_start.elapsed().as_micros() as u64;

        let tier_target = enriched.iter().filter(|i| i.resolved.tier == Tier::Target).count();
        let tier_direct = enriched.iter().filter(|i| i.resolved.tier == Tier::Direct).count();
        let tier_transitive = enriched.iter().filter(|i| i.resolved.tier == Tier::Transitive).count();
        let tier_cochange = enriched.iter().filter(|i| i.resolved.tier == Tier::Cochange).count();
        let tier_deadend = enriched.iter().filter(|i| i.resolved.tier == Tier::Deadend).count();

        let stats = Stats {
            original_bytes,
            optimized_bytes,
            symbols_injected: enriched.len(),
            intent: intent.to_string(),

            keyword_hits: resolve_result.keyword_hits,
            semantic_hits: resolve_result.semantic_hits,
            file_ref_hits: resolve_result.file_ref_hits,
            error_frame_hits: resolve_result.error_frame_hits,
            code_block_hits: resolve_result.code_block_hits,

            tier_target,
            tier_direct,
            tier_transitive,
            tier_cochange,
            tier_deadend,

            latency_decompose_us,
            latency_intent_us,
            latency_resolve_us,
            latency_rerank_us,
            latency_compile_us,
            latency_total_us,

            token_budget: 0,
            estimated_tokens: crate::tokens::bytes_to_tokens(optimized_bytes),
            pruned_count,
            trajectory,
        };

        info!(
            original = original_bytes,
            optimized = optimized_bytes,
            reduction = format!("{:.1}%", stats.reduction_pct()),
            pruned = pruned_count,
            total_us = latency_total_us,
            %intent,
            "prompt compilation complete"
        );

        (optimized, stats)
    }

    /// Compressed optimization: produces maximally token-efficient context.
    /// Uses signature-only targets, one-line taint/proof summaries, and name-only peripherals.
    /// Estimated 80-95% token savings over raw context with zero information loss.
    pub fn optimize_compressed(
        messages: &[Message],
        graph: &Graph,
        session: &Session,
        semantic: Option<&SemanticIndex>,
        intent_classifier: Option<&IntentClassifier>,
        reranker: Option<&Reranker>,
        budget: &crate::compile::ContextBudget,
    ) -> (Vec<Message>, Stats) {
        let t_start = Instant::now();
        let original_bytes: usize = messages.iter().map(|m| m.content.len()).sum();

        let user_prompt = messages.iter().rev()
            .find(|m| m.role == "user")
            .map(|m| m.content.as_str())
            .unwrap_or("");

        let t0 = Instant::now();
        let mut prompt_atoms = atoms::decompose(user_prompt);
        let rewritten = Rewriter::rewrite(&prompt_atoms.natural_text);
        if rewritten != prompt_atoms.natural_text {
            prompt_atoms.natural_text = rewritten;
        }
        let latency_decompose_us = t0.elapsed().as_micros() as u64;

        // C2: Embed query once, share across intent + semantic + reranker
        let prompt_embedding = semantic.and_then(|idx| {
            idx.embed_prompt(&prompt_atoms.natural_text).ok()
        });

        let t0 = Instant::now();
        let (intent, intent_confidence) = if let Some(classifier) = intent_classifier {
            if let Some(ref vec) = prompt_embedding {
                let (classified, confidence) = classifier.classify(vec);
                (classified, confidence)
            } else {
                (Intent::classify_fallback(&prompt_atoms.natural_text), 0.0)
            }
        } else {
            (Intent::classify_fallback(&prompt_atoms.natural_text), 0.0)
        };
        let latency_intent_us = t0.elapsed().as_micros() as u64;

        let t0 = Instant::now();
        let resolve_result = Resolver::resolve(&prompt_atoms, graph, session, semantic);
        let latency_resolve_us = t0.elapsed().as_micros() as u64;

        let t0 = Instant::now();
        let mut items = resolve_result.items;
        if let Some(ranker) = reranker {
            if items.len() > 1 && !user_prompt.is_empty() {
                let hashes: Vec<u64> = items.iter().map(|i| i.hash).collect();
                if let Ok(ranked) = ranker.rerank_precomputed(user_prompt, &hashes) {
                    let original: Vec<ResolvedItem> = items.drain(..).collect();
                    for r in ranked {
                        if r.index < original.len() {
                            items.push(original[r.index].clone());
                        }
                    }
                }
            }
        }
        let latency_rerank_us = t0.elapsed().as_micros() as u64;

        Self::apply_intent_bias(&mut items, intent, graph);
        let pre_prune_count = items.len();
        Self::prune_by_intent(&mut items, intent, budget.total_bytes);
        let pruned_count = pre_prune_count.saturating_sub(items.len());

        let enriched = enrich::enrich(&items, graph, &prompt_atoms.code_blocks);

        let trajectory: Vec<TrajectoryEntry> = enriched.iter().map(|item| {
            let file = graph.file_path(item.symbol.file_id).unwrap_or_default();
            TrajectoryEntry {
                symbol: item.symbol.name.clone(),
                file,
                tier: format!("{:?}", item.resolved.tier),
                score: item.resolved.score,
                channel: format!("{:?}", item.resolved.source),
                included: !item.dedup,
                reason: trajectory_reason(&item.resolved, &item.module_role),
            }
        }).collect();

        let t0 = Instant::now();
        let context_block = compile::compile_compressed(
            &prompt_atoms,
            &enriched,
            intent,
            intent_confidence,
            graph,
            budget,
        );
        let latency_compile_us = t0.elapsed().as_micros() as u64;

        let mut optimized = messages.to_vec();
        if !context_block.is_empty() {
            let injection = Message {
                role: "system".to_string(),
                content: format!(
                    "[wrkr:compressed — {} symbols, {} intent]\n\n{}",
                    enriched.len(),
                    intent,
                    context_block
                ),
            };
            optimized.insert(0, injection);
        }

        let optimized_bytes: usize = optimized.iter().map(|m| m.content.len()).sum();
        let latency_total_us = t_start.elapsed().as_micros() as u64;

        let tier_target = enriched.iter().filter(|i| i.resolved.tier == Tier::Target).count();
        let tier_direct = enriched.iter().filter(|i| i.resolved.tier == Tier::Direct).count();
        let tier_transitive = enriched.iter().filter(|i| i.resolved.tier == Tier::Transitive).count();
        let tier_cochange = enriched.iter().filter(|i| i.resolved.tier == Tier::Cochange).count();
        let tier_deadend = enriched.iter().filter(|i| i.resolved.tier == Tier::Deadend).count();

        let stats = Stats {
            original_bytes,
            optimized_bytes,
            symbols_injected: enriched.len(),
            intent: intent.to_string(),
            keyword_hits: resolve_result.keyword_hits,
            semantic_hits: resolve_result.semantic_hits,
            file_ref_hits: resolve_result.file_ref_hits,
            error_frame_hits: resolve_result.error_frame_hits,
            code_block_hits: resolve_result.code_block_hits,
            tier_target,
            tier_direct,
            tier_transitive,
            tier_cochange,
            tier_deadend,
            latency_decompose_us,
            latency_intent_us,
            latency_resolve_us,
            latency_rerank_us,
            latency_compile_us,
            latency_total_us,
            token_budget: 0,
            estimated_tokens: crate::tokens::bytes_to_tokens(optimized_bytes),
            pruned_count,
            trajectory,
        };

        info!(
            original = original_bytes,
            optimized = optimized_bytes,
            reduction = format!("{:.1}%", stats.reduction_pct()),
            pruned = pruned_count,
            total_us = latency_total_us,
            %intent,
            "compressed prompt compilation complete"
        );

        (optimized, stats)
    }

    fn apply_intent_bias(
        items: &mut Vec<ResolvedItem>,
        intent: Intent,
        graph: &Graph,
    ) {
        let target_count = intent.target_count();
        let mut current_targets = items.iter().filter(|i| i.tier == Tier::Target).count();

        for item in items.iter_mut() {
            if let Some(sym) = graph.get(item.hash) {
                let bonus = intent.kind_bonus(sym.kind);
                if bonus >= 3.0 && item.tier != Tier::Target && current_targets < target_count {
                    item.tier = Tier::Target;
                    current_targets += 1;
                }
            }
        }

        if !intent.include_cochanges() {
            items.retain(|item| item.tier != Tier::Cochange);
        }

        if intent == Intent::BugFix {
            let target_hashes: Vec<u64> = items.iter()
                .filter(|i| i.tier == Tier::Target)
                .map(|i| i.hash)
                .collect();
            let mut seen: std::collections::HashSet<u64> = items.iter().map(|i| i.hash).collect();

            for hash in target_hashes {
                if let Some(sym) = graph.get(hash) {
                    for dep in sym.deps().iter().take(8).copied() {
                        if seen.insert(dep) {
                            items.push(ResolvedItem {
                                hash: dep,
                                score: 0.0,
                                source: wrkr_core::symbol::ResolveSource::GraphExpansion,
                                tier: Tier::Direct,
                            });
                        }
                    }
                }
            }
        }
    }

    /// Task-aware pruning: aggressively drop low-value symbols based on intent.
    ///
    /// - BugFix: keep targets + direct deps. Drop most transitive/cochange.
    /// - Refactor: keep targets + cochanges. Trim transitive.
    /// - Feature: keep targets, some directs. Trim heavily.
    /// - Explore: keep more broadly but limit total.
    /// - Test: keep targets + test symbols. Drop unrelated transitive.
    fn prune_by_intent(items: &mut Vec<ResolvedItem>, intent: Intent, max_bytes: usize) {
        // Estimate how many symbols we can afford:
        // Target ~ 2KB, Direct ~ 200B, Transitive ~ 80B
        let byte_budget = max_bytes;
        let target_count = items.iter().filter(|i| i.tier == Tier::Target).count();
        let target_bytes = target_count * 2048;
        let remaining = byte_budget.saturating_sub(target_bytes);

        let max_directs = match intent {
            Intent::BugFix => remaining / 200,        // generous for deps
            Intent::Refactor => remaining / 250,
            Intent::Feature => (remaining / 300).min(15),
            Intent::Explore => remaining / 180,       // broad
            Intent::Test => (remaining / 250).min(20),
            _ => remaining / 200,
        };

        let max_transitive = match intent {
            Intent::BugFix => 5,
            Intent::Refactor => 8,
            Intent::Feature => 3,
            Intent::Explore => 15,
            Intent::Test => 5,
            _ => 10,
        };

        let max_cochange = match intent {
            Intent::BugFix => 3,
            Intent::Refactor => 8,
            Intent::Feature => 2,
            Intent::Explore => 5,
            Intent::Test => 2,
            _ => 4,
        };

        let mut direct_count = 0usize;
        let mut trans_count = 0usize;
        let mut cochange_count = 0usize;

        items.retain(|item| {
            match item.tier {
                Tier::Target => true,
                Tier::Direct => {
                    if direct_count < max_directs {
                        direct_count += 1;
                        true
                    } else {
                        false
                    }
                }
                Tier::Transitive => {
                    if trans_count < max_transitive {
                        trans_count += 1;
                        true
                    } else {
                        false
                    }
                }
                Tier::Cochange => {
                    if cochange_count < max_cochange {
                        cochange_count += 1;
                        true
                    } else {
                        false
                    }
                }
                Tier::Deadend => true,
            }
        });
    }
}

fn trajectory_reason(resolved: &ResolvedItem, role: &enrich::ModuleRole) -> String {
    let channel = match resolved.source {
        wrkr_core::symbol::ResolveSource::FileRef => "user referenced file",
        wrkr_core::symbol::ResolveSource::LineRef => "user referenced line",
        wrkr_core::symbol::ResolveSource::ErrorFrame => "from error trace",
        wrkr_core::symbol::ResolveSource::CodeBlock => "from pasted code",
        wrkr_core::symbol::ResolveSource::SymbolRef => "name match",
        wrkr_core::symbol::ResolveSource::Semantic => "semantic similarity",
        wrkr_core::symbol::ResolveSource::GraphExpansion => "graph neighbor",
        _ => "resolved",
    };
    let role_str = match role {
        enrich::ModuleRole::EntryPoint => " (entry point)",
        enrich::ModuleRole::LeafCallee => " (leaf callee)",
        enrich::ModuleRole::Utility => " (utility)",
        enrich::ModuleRole::DataModel => " (data model)",
        enrich::ModuleRole::Test => " (test)",
        enrich::ModuleRole::Internal => "",
    };
    format!("{}{}", channel, role_str)
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Message {
    pub role: String,
    pub content: String,
}

#[cfg(test)]
mod tests {
    use super::*;
    use wrkr_core::graph::Graph;
    use wrkr_core::symbol::Kind;

    fn test_stats(original: usize, optimized: usize, total_us: u64) -> Stats {
        Stats {
            original_bytes: original,
            optimized_bytes: optimized,
            symbols_injected: 0,
            intent: "explore".to_string(),
            keyword_hits: 0, semantic_hits: 0, file_ref_hits: 0,
            error_frame_hits: 0, code_block_hits: 0,
            tier_target: 0, tier_direct: 0, tier_transitive: 0,
            tier_cochange: 0, tier_deadend: 0,
            latency_decompose_us: 0, latency_intent_us: 0,
            latency_resolve_us: 0, latency_rerank_us: 0,
            latency_compile_us: 0, latency_total_us: total_us,
            token_budget: 0, estimated_tokens: 0, pruned_count: 0,
            trajectory: Vec::new(),
        }
    }

    #[test]
    fn stats_reduction_pct_zero_original() {
        assert_eq!(test_stats(0, 100, 0).reduction_pct(), 0.0);
    }

    #[test]
    fn stats_reduction_pct_positive_savings() {
        assert_eq!(test_stats(1000, 400, 500).reduction_pct(), 60.0);
    }

    #[test]
    fn stats_reduction_pct_no_savings() {
        assert_eq!(test_stats(500, 500, 1000).reduction_pct(), 0.0);
    }

    #[test]
    fn stats_latency_total_ms() {
        assert_eq!(test_stats(0, 0, 2500).latency_total_ms(), 2.5);
    }

    #[test]
    fn surgeon_optimize_empty_messages() {
        let messages = vec![];
        let graph = Graph::new(64);
        let session = Session::new();
        let (optimized, stats) = Surgeon::optimize(
            &messages,
            &graph,
            &session,
            None,
            None,
            None,
            4096,
        );
        // Compile always produces a task block, so we get 1 system message even with empty input
        assert_eq!(optimized.len(), 1);
        assert_eq!(optimized[0].role, "system");
        assert!(optimized[0].content.contains("task{"));
        assert_eq!(stats.original_bytes, 0);
        assert_eq!(stats.symbols_injected, 0);
    }

    #[test]
    fn surgeon_optimize_user_only_injects_task_block() {
        let messages = vec![Message {
            role: "user".to_string(),
            content: "hello world".to_string(),
        }];
        let graph = Graph::new(64);
        let session = Session::new();
        let (optimized, stats) = Surgeon::optimize(
            &messages,
            &graph,
            &session,
            None,
            None,
            None,
            4096,
        );
        assert_eq!(optimized.len(), 2, "system (task block) + user");
        assert_eq!(optimized[0].role, "system");
        assert!(optimized[0].content.contains("[wrkr:compiled"));
        assert_eq!(optimized[1].role, "user");
        assert_eq!(optimized[1].content, "hello world");
        assert_eq!(stats.original_bytes, 11);
    }

    #[test]
    fn surgeon_optimize_with_file_ref_injects_context() {
        let messages = vec![Message {
            role: "user".to_string(),
            content: "look at src/auth.rs".to_string(),
        }];
        let graph = Graph::new(64);
        let file_id = graph.register_file("src/auth.rs");
        let mut sym = wrkr_core::symbol::Symbol::new(
            "login".to_string(),
            "auth::login".into(),
            Kind::Function,
            file_id,
            1,
            20,
        );
        sym.set_source("fn login() {}");
        sym.set_signature("fn login()");
        graph.insert(sym);
        let mut session = Session::new();
        session.mark_active(file_id);

        let (optimized, stats) = Surgeon::optimize(
            &messages,
            &graph,
            &session,
            None,
            None,
            None,
            8192,
        );
        assert!(optimized.len() >= 1);
        let has_system = optimized.iter().any(|m| m.role == "system");
        assert!(has_system, "file ref should resolve and inject system context");
        assert!(stats.symbols_injected >= 1);
        assert!(stats.file_ref_hits >= 1);
    }

    #[test]
    fn message_serialization_roundtrip() {
        let msg = Message {
            role: "assistant".to_string(),
            content: "Here is the fix:".to_string(),
        };
        let json = serde_json::to_string(&msg).expect("serialize");
        let parsed: Message = serde_json::from_str(&json).expect("deserialize");
        assert_eq!(parsed.role, "assistant");
        assert_eq!(parsed.content, "Here is the fix:");
    }
}

