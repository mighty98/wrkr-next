use wrkr_core::graph::Graph;
use wrkr_core::symbol::{ResolveSource, Symbol};
use wrkr_core::tier::Tier;
use wrkr_models::SemanticIndex;
use crate::atoms::PromptAtoms;
use crate::session::Session;
use tracing::debug;

const SEMANTIC_TOP_K: usize = 30;
const SEMANTIC_THRESHOLD: f32 = 0.25;
/// Score threshold for Target tier (80% of max).
const TARGET_SCORE_THRESHOLD: f64 = 0.80;
/// Score threshold for Direct tier (50% of max).
const DIRECT_SCORE_THRESHOLD: f64 = 0.50;
/// Maximum number of expansion seeds for graph expansion.
const MAX_EXPANSION_SEEDS: usize = 5;

/// Score bonuses for each resolution channel.
/// Explicit user references score highest — they're unambiguous.
const SCORE_FILE_REF: f64 = 20.0;
const SCORE_LINE_REF: f64 = 22.0;
const SCORE_ERROR_FRAME: f64 = 18.0;
const SCORE_CODE_BLOCK: f64 = 15.0;
const SCORE_SYMBOL_REF: f64 = 8.0;
const SCORE_KEYWORD: f64 = 2.0;
const SCORE_KEYWORD_BOOST: f64 = 5.0;
const SCORE_GRAPH_DEP: f64 = 1.0;
const SCORE_GRAPH_DEPENDENT: f64 = 0.5;

pub struct ResolveResult {
    pub items: Vec<ResolvedItem>,
    pub keyword_hits: usize,
    pub semantic_hits: usize,
    pub file_ref_hits: usize,
    pub error_frame_hits: usize,
    pub code_block_hits: usize,
}

/// A single resolved symbol with its score and provenance.
#[derive(Debug, Clone)]
pub struct ResolvedItem {
    pub hash: u64,
    pub score: f64,
    pub source: ResolveSource,
    pub tier: Tier,
}

/// Resolves prompt atoms into concrete graph symbols.
///
/// Architecture: **multi-signal, single merge**.
///
/// Each atom type feeds a dedicated resolution channel:
/// - file_refs → direct graph lookup by path/basename
/// - error_frames → parse function/file → graph lookup
/// - code_blocks → extract identifiers → graph lookup
/// - symbol_refs → graph name lookup
/// - natural_text → semantic embedding pipeline
///
/// All channels produce scored results that merge into one list.
/// Explicit references (file, line, error frame) always outscore
/// semantic results, ensuring the LLM focuses where the user pointed.
pub struct Resolver;

impl Resolver {
    pub fn resolve(
        atoms: &PromptAtoms,
        graph: &Graph,
        session: &Session,
        semantic: Option<&SemanticIndex>,
    ) -> ResolveResult {
        let mut scored: Vec<(u64, f64, ResolveSource)> = Vec::new();
        let mut seen = std::collections::HashSet::new();

        let mut file_ref_hits = 0;
        let mut error_frame_hits = 0;
        let mut code_block_hits = 0;

        let active_file = session.active_files().into_iter().next();

        // ── Channel 1: File references (highest confidence) ─────────────
        for fref in &atoms.file_refs {
            let file_id = graph.file_id(&fref.raw)
                .or_else(|| {
                    std::path::Path::new(&fref.raw)
                        .file_name()
                        .and_then(|n| graph.file_id_by_basename(&n.to_string_lossy()))
                });

            if let Some(fid) = file_id {
                let sym_hashes = graph.symbols_in_file(fid);

                if !fref.lines.is_empty() {
                    // Line refs: find symbols whose span contains any of the referenced lines
                    for line in &fref.lines {
                        for hash in &sym_hashes {
                            if let Some(sym) = graph.get(*hash) {
                                if sym.start <= *line && sym.end >= *line {
                                    let base = Self::score(&sym, session);
                                    if seen.insert(*hash) {
                                        scored.push((*hash, base + SCORE_LINE_REF, ResolveSource::LineRef));
                                        file_ref_hits += 1;
                                    }
                                } else if seen.insert(*hash) {
                                    // Other symbols in the file get a file-level boost
                                    let base = Self::score(&sym, session);
                                    scored.push((*hash, base + SCORE_FILE_REF * 0.3, ResolveSource::FileRef));
                                }
                            }
                        }
                    }
                } else {
                    // No line: all symbols in file
                    for hash in &sym_hashes {
                        if seen.insert(*hash) {
                            if let Some(sym) = graph.get(*hash) {
                                let base = Self::score(&sym, session);
                                scored.push((*hash, base + SCORE_FILE_REF, ResolveSource::FileRef));
                                file_ref_hits += 1;
                            }
                        }
                    }
                }
            }
        }

        // ── Channel 2: Error frames ─────────────────────────────────────
        for frame in &atoms.error_frames {
            // Try to resolve by file+line first
            if let Some(ref file) = frame.file {
                let file_id = graph.file_id(file)
                    .or_else(|| {
                        std::path::Path::new(file)
                            .file_name()
                            .and_then(|n| graph.file_id_by_basename(&n.to_string_lossy()))
                    });

                if let Some(fid) = file_id {
                    if let Some(line) = frame.line {
                        let sym_hashes = graph.symbols_in_file(fid);
                        for hash in &sym_hashes {
                            if let Some(sym) = graph.get(*hash) {
                                if sym.start <= line && sym.end >= line {
                                    if seen.insert(*hash) {
                                        let base = Self::score(&sym, session);
                                        scored.push((*hash, base + SCORE_ERROR_FRAME, ResolveSource::ErrorFrame));
                                        error_frame_hits += 1;
                                    }
                                }
                            }
                        }
                    }
                }
            }

            // Also try to resolve by function name
            if let Some(ref func) = frame.function {
                let hashes = graph.resolve(func, active_file);
                for hash in hashes {
                    if seen.insert(hash) {
                        if let Some(sym) = graph.get(hash) {
                            let base = Self::score(&sym, session);
                            scored.push((hash, base + SCORE_ERROR_FRAME * 0.8, ResolveSource::ErrorFrame));
                            error_frame_hits += 1;
                        }
                    } else {
                        boost_existing(&mut scored, hash, 4.0);
                    }
                }
            }
        }

        // ── Channel 3: Code blocks ──────────────────────────────────────
        for block in &atoms.code_blocks {
            // Extract identifiers from the code block and resolve each
            let identifiers = extract_code_identifiers(&block.content);
            for ident in &identifiers {
                let hashes = graph.resolve(ident, active_file);
                for hash in hashes {
                    if seen.insert(hash) {
                        if let Some(sym) = graph.get(hash) {
                            let base = Self::score(&sym, session);
                            scored.push((hash, base + SCORE_CODE_BLOCK, ResolveSource::CodeBlock));
                            code_block_hits += 1;
                        }
                    } else {
                        boost_existing(&mut scored, hash, 3.0);
                    }
                }
            }
        }

        // ── Channel 4: Symbol references ────────────────────────────────
        let mut keyword_hits = 0;
        for name in &atoms.symbol_refs {
            let hashes = graph.resolve(name, active_file);
            for hash in hashes {
                if seen.insert(hash) {
                    if let Some(sym) = graph.get(hash) {
                        let base = Self::score(&sym, session);
                        scored.push((hash, base + SCORE_SYMBOL_REF, ResolveSource::SymbolRef));
                        keyword_hits += 1;
                    }
                } else {
                    boost_existing(&mut scored, hash, SCORE_KEYWORD_BOOST);
                }
            }
        }

        // ── Channel 5: Natural text → semantic pipeline ─────────────────
        let mut semantic_hits = 0;
        if let Some(idx) = semantic {
            if !atoms.natural_text.is_empty() {
                let queries = decompose_prompt(&atoms.natural_text);
                for (qi, q) in queries.iter().enumerate() {
                    if let Ok(hits) = idx.query(q, SEMANTIC_TOP_K) {
                        let weight = if qi == 0 { 10.0 } else { 6.0 };
                        for hit in hits {
                            if hit.score >= SEMANTIC_THRESHOLD {
                                if seen.insert(hit.hash) {
                                    if let Some(sym) = graph.get(hit.hash) {
                                        let base = Self::score(&sym, session);
                                        let boost = hit.score as f64 * weight;
                                        scored.push((hit.hash, base + boost, ResolveSource::Semantic));
                                        semantic_hits += 1;
                                    }
                                } else {
                                    boost_existing(&mut scored, hit.hash, hit.score as f64 * weight * 0.5);
                                }
                            }
                        }
                    }
                }
                debug!(hits = semantic_hits, queries = queries.len(), "semantic retrieval");
            }
        }

        // ── Channel 6: Keyword matching on natural text (secondary) ─────
        let tokens = prompt_tokens(&atoms.natural_text);
        for token in &tokens {
            let hashes = graph.resolve(token, active_file);
            for hash in hashes {
                if seen.insert(hash) {
                    if let Some(sym) = graph.get(hash) {
                        let base = Self::score(&sym, session);
                        scored.push((hash, base + SCORE_KEYWORD, ResolveSource::SymbolRef));
                        keyword_hits += 1;
                    }
                } else {
                    boost_existing(&mut scored, hash, SCORE_KEYWORD_BOOST);
                }
            }
        }
        debug!(hits = keyword_hits, "keyword matching");

        // ── Graph expansion on top seeds ────────────────────────────────
        let expansion_seeds: Vec<u64> = {
            let mut tmp = scored.clone();
            tmp.sort_by(|a, b| b.1.partial_cmp(&a.1).unwrap_or(std::cmp::Ordering::Equal));
            tmp.iter().take(MAX_EXPANSION_SEEDS).map(|(h, _, _)| *h).collect()
        };

        for seed in expansion_seeds {
            if let Some(sym) = graph.get(seed) {
                for dep in sym.deps().iter().take(MAX_EXPANSION_SEEDS).copied() {
                    if seen.insert(dep) {
                        if let Some(dep_sym) = graph.get(dep) {
                            let base = Self::score(&dep_sym, session);
                            scored.push((dep, base + SCORE_GRAPH_DEP, ResolveSource::GraphExpansion));
                        }
                    }
                }
                for dep in sym.dependents().iter().take(3).copied() {
                    if seen.insert(dep) {
                        if let Some(dep_sym) = graph.get(dep) {
                            let base = Self::score(&dep_sym, session);
                            scored.push((dep, base + SCORE_GRAPH_DEPENDENT, ResolveSource::GraphExpansion));
                        }
                    }
                }
            }
        }

        // ── B3: Structural coherence boost ────────────────────────────────
        // Symbols that form connected clusters in the call graph get boosted;
        // isolated symbols (high semantic but no graph connection) get penalized.
        Self::apply_structural_coherence(&mut scored, graph);

        // ── Sort, dedup, tier ───────────────────────────────────────────
        scored.sort_by(|a, b| {
            b.1.partial_cmp(&a.1)
                .unwrap_or(std::cmp::Ordering::Equal)
                .then_with(|| a.0.cmp(&b.0))
        });
        scored.dedup_by_key(|s| s.0);

        let items = Self::assign_tiers(&scored, graph);

        ResolveResult {
            items,
            keyword_hits,
            semantic_hits,
            file_ref_hits,
            error_frame_hits,
            code_block_hits,
        }
    }

    fn score(sym: &Symbol, session: &Session) -> f64 {
        let mut score = sym.priority() as f64;

        if session.is_active_file(sym.file_id) {
            score += 10.0;
        }
        if session.is_dirty_file(sym.file_id) {
            score += 8.0;
        }

        score += session.file_recency(sym.file_id);

        // B1: Adaptive retrieval feedback — decay symbols never used by LLM, boost frequently used
        score *= session.usage_bias(sym.hash);

        score
    }

    /// Assign tiers based on score distribution and resolve source.
    ///
    /// Explicit references (FileRef, LineRef, ErrorFrame) are always Target.
    /// Score-based thresholds determine the rest:
    /// - Target: score >= 80% of max
    /// - Direct: score >= 50% of max
    /// - Transitive: everything else
    fn assign_tiers(scored: &[(u64, f64, ResolveSource)], graph: &Graph) -> Vec<ResolvedItem> {
        let mut result = Vec::new();
        let mut seen = std::collections::HashSet::new();

        if scored.is_empty() {
            return result;
        }

        let max_score = scored[0].1;
        let target_threshold = max_score * TARGET_SCORE_THRESHOLD;
        let direct_threshold = max_score * DIRECT_SCORE_THRESHOLD;

        for &(hash, score, source) in scored {
            if !seen.insert(hash) {
                continue;
            }

            let tier = match source {
                // Explicit references from the user → always Target
                ResolveSource::FileRef | ResolveSource::LineRef | ResolveSource::ErrorFrame
                    if score >= target_threshold * 0.5 => Tier::Target,
                _ if score >= target_threshold => Tier::Target,
                _ if score >= direct_threshold => Tier::Direct,
                _ => Tier::Transitive,
            };

            result.push(ResolvedItem { hash, score, source, tier });

            // Expand Target's graph neighbors
            if tier == Tier::Target {
                if let Some(sym) = graph.get(hash) {
                    for dep in sym.deps() {
                        if seen.insert(dep) {
                            result.push(ResolvedItem {
                                hash: dep,
                                score: score * 0.4,
                                source: ResolveSource::GraphExpansion,
                                tier: Tier::Direct,
                            });
                        }
                    }
                    for co in sym.cochanges() {
                        if seen.insert(co) {
                            result.push(ResolvedItem {
                                hash: co,
                                score: score * 0.2,
                                source: ResolveSource::GraphExpansion,
                                tier: Tier::Cochange,
                            });
                        }
                    }
                }
            }
        }

        result
    }

    /// B3: Boost symbols that form connected subgraphs among candidates.
    /// Relevant code tends to be topologically clustered — isolated symbols
    /// with only semantic hits but no graph connection to other candidates
    /// are likely false positives.
    fn apply_structural_coherence(scored: &mut Vec<(u64, f64, ResolveSource)>, graph: &Graph) {
        if scored.len() < 3 {
            return;
        }

        let candidate_set: std::collections::HashSet<u64> = scored.iter().map(|(h, _, _)| *h).collect();

        let mut connection_counts: std::collections::HashMap<u64, usize> = std::collections::HashMap::new();
        for &(hash, _, _) in scored.iter() {
            if let Some(sym) = graph.get(hash) {
                let mut connections = 0usize;
                for edge in sym.outgoing.iter().chain(sym.incoming.iter()) {
                    if candidate_set.contains(&edge.target) && edge.target != hash {
                        connections += 1;
                    }
                }
                connection_counts.insert(hash, connections);
            }
        }

        let max_connections = connection_counts.values().copied().max().unwrap_or(0);
        if max_connections == 0 {
            return;
        }

        for entry in scored.iter_mut() {
            let connections = connection_counts.get(&entry.0).copied().unwrap_or(0);
            if connections >= 2 {
                let boost = (connections as f64 / max_connections as f64) * 0.2;
                entry.1 *= 1.0 + boost;
            } else if connections == 0 && entry.2 == ResolveSource::Semantic {
                entry.1 *= 0.85;
            }
        }
    }
}

fn boost_existing(scored: &mut Vec<(u64, f64, ResolveSource)>, hash: u64, amount: f64) {
    for entry in scored.iter_mut() {
        if entry.0 == hash {
            entry.1 += amount;
            break;
        }
    }
}

/// Extract identifiers from a code block for graph resolution.
fn extract_code_identifiers(code: &str) -> Vec<String> {
    let mut idents = Vec::new();
    let mut seen = std::collections::HashSet::new();

    for token in code.split(|c: char| !c.is_alphanumeric() && c != '_') {
        let t = token.trim();
        if t.len() >= 2 && !is_keyword(t) && seen.insert(t.to_string()) {
            idents.push(t.to_string());
        }
    }
    idents
}

fn is_keyword(s: &str) -> bool {
    matches!(s,
        "fn" | "let" | "mut" | "pub" | "use" | "mod" | "impl" | "struct" | "enum" | "trait"
        | "if" | "else" | "for" | "while" | "loop" | "match" | "return" | "break" | "continue"
        | "self" | "Self" | "super" | "crate" | "true" | "false" | "as" | "in" | "ref" | "where"
        | "const" | "static" | "async" | "await" | "move" | "type" | "dyn" | "unsafe" | "extern"
        | "def" | "class" | "import" | "from" | "pass" | "None" | "True" | "False" | "with"
        | "var" | "function" | "new" | "this" | "null" | "undefined" | "try" | "catch"
        | "throw" | "finally" | "switch" | "case" | "default" | "export" | "extends" | "void"
    )
}

/// Decompose a prompt into multiple semantic queries.
fn decompose_prompt(prompt: &str) -> Vec<String> {
    let mut queries = vec![prompt.to_string()];

    let parts: Vec<&str> = prompt
        .split(|c: char| c == '.' || c == '?' || c == '!' || c == ';')
        .map(|s| s.trim())
        .filter(|s| s.len() > 10)
        .collect();

    if parts.len() > 1 {
        for part in &parts {
            queries.push(part.to_string());
        }
        return queries;
    }

    for sep in &[" and ", " but ", " however ", " also ", " because ", " since ", " when "] {
        if prompt.contains(sep) {
            let halves: Vec<&str> = prompt.splitn(2, sep).collect();
            if halves.len() == 2 && halves[0].len() > 10 && halves[1].len() > 10 {
                queries.push(halves[0].trim().to_string());
                queries.push(halves[1].trim().to_string());
                return queries;
            }
        }
    }

    let comma_parts: Vec<&str> = prompt
        .split(',')
        .map(|s| s.trim())
        .filter(|s| s.len() > 10)
        .collect();
    if comma_parts.len() >= 2 {
        for part in &comma_parts {
            queries.push(part.to_string());
        }
    }

    queries
}

fn prompt_tokens(prompt: &str) -> Vec<String> {
    prompt
        .split(|c: char| !c.is_alphanumeric() && c != '_')
        .filter(|w| !w.is_empty() && w.len() > 1)
        .map(|w| w.to_string())
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn prompt_tokens_no_filtering() {
        let tokens = prompt_tokens("fix the watcher bug in SemanticIndex");
        assert!(tokens.contains(&"fix".to_string()));
        assert!(tokens.contains(&"the".to_string()));
        assert!(tokens.contains(&"watcher".to_string()));
        assert!(tokens.contains(&"SemanticIndex".to_string()));
    }

    #[test]
    fn prompt_tokens_preserves_identifiers() {
        let tokens = prompt_tokens("refactor get_user_by_id to use async");
        assert!(tokens.contains(&"get_user_by_id".to_string()));
        assert!(tokens.contains(&"async".to_string()));
    }

    #[test]
    fn code_identifier_extraction() {
        let idents = extract_code_identifiers("fn handle_chat(state: AppState) -> Result<Response>");
        assert!(idents.contains(&"handle_chat".to_string()));
        assert!(idents.contains(&"AppState".to_string()));
        assert!(idents.contains(&"Result".to_string()));
        assert!(idents.contains(&"Response".to_string()));
        assert!(!idents.contains(&"fn".to_string()));
    }
}
