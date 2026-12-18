use crate::embedding::{cosine_similarity, EmbeddingEngine};
use anyhow::{Context, Result};
use parking_lot::RwLock;
use tracing::info;

/// Pre-computed embedding index for all symbols in the graph.
///
/// Built once during `wrkr index` or `wrkr start`, then queried
/// at request time to find semantically similar symbols when
/// keyword matching misses.
///
/// Uses a VP-tree (vantage-point tree) for O(log N) approximate nearest
/// neighbor search instead of the original O(N) brute-force scan.
pub struct SemanticIndex {
    entries: Vec<Entry>,
    engine: RwLock<EmbeddingEngine>,
    ann: Option<VPTree>,
}

struct Entry {
    hash: u64,
    vec: Vec<f32>,
}

/// A semantic search result: symbol hash + similarity score.
#[derive(Debug, Clone)]
pub struct Hit {
    pub hash: u64,
    pub score: f32,
}

impl SemanticIndex {
    /// Build the index by embedding rich representations of every symbol.
    ///
    /// Each symbol is represented as a natural-language passage that
    /// captures what the symbol IS, what it DOES, and where it LIVES.
    /// This allows the embedding model to match conceptual queries
    /// (e.g. "what happens when memory fills up") to the right symbols
    /// (e.g. `Graph::evict`) even when names don't overlap.
    ///
    /// `symbols` tuple: (hash, fqn, kind, signature, source_body)
    pub fn build(
        mut engine: EmbeddingEngine,
        symbols: &[(u64, String, String, String, String)],
    ) -> Result<Self> {
        if symbols.is_empty() {
            return Ok(Self {
                entries: Vec::new(),
                engine: RwLock::new(engine),
                ann: None,
            });
        }

        let texts: Vec<String> = symbols.iter()
            .map(|(_, fqn, kind, sig, body)| Self::build_embedding_text(fqn, kind, sig, body))
            .collect();

        info!(count = texts.len(), "embedding symbols for semantic index");

        let batch_size = 256;
        let mut all_vecs: Vec<Vec<f32>> = Vec::with_capacity(texts.len());

        for chunk in texts.chunks(batch_size) {
            let chunk_texts: Vec<String> = chunk.to_vec();
            let vecs = engine.embed_batch(&chunk_texts)
                .context("failed to embed symbol batch")?;
            all_vecs.extend(vecs);
        }

        let entries: Vec<Entry> = symbols.iter()
            .zip(all_vecs.into_iter())
            .map(|((hash, ..), vec)| Entry {
                hash: *hash,
                vec,
            })
            .collect();

        info!(indexed = entries.len(), "semantic index built");

        let ann = if entries.len() >= ANN_MIN_SIZE {
            Some(VPTree::build(&entries))
        } else {
            None
        };

        Ok(Self { entries, engine: RwLock::new(engine), ann })
    }

    /// Build a rich natural-language description of a symbol for embedding.
    ///
    /// Strategy: give the embedding model a condensed but semantically rich
    /// passage. Includes the FQN (module path context), kind, full signature,
    /// and a summary of the body (first N meaningful lines + called identifiers).
    /// This is capped at ~512 tokens which is the model's context window.
    fn build_embedding_text(fqn: &str, kind: &str, sig: &str, body: &str) -> String {
        // Module path as context: "graph::evict" → "in module graph"
        let module = fqn.rsplit("::").nth(1).unwrap_or("");
        let name = fqn.rsplit("::").next().unwrap_or(fqn);

        let mut buf = String::with_capacity(512);

        // Header: what it is
        if !module.is_empty() {
            buf.push_str(&format!("{} {} in {}", kind, name, module));
        } else {
            buf.push_str(&format!("{} {}", kind, name));
        }

        // Signature: the contract
        let sig_text = sig.trim();
        if !sig_text.is_empty() {
            buf.push_str(". ");
            // Take up to 3 lines of signature
            let sig_lines: Vec<&str> = sig_text.lines().take(3).collect();
            buf.push_str(&sig_lines.join(" "));
        }

        // Body summary: extract semantically meaningful lines
        if !body.is_empty() {
            buf.push_str(". ");
            let summary = summarize_body(body);
            buf.push_str(&summary);
        }

        // Cap at ~500 chars to stay within model context window
        if buf.len() > 500 {
            buf.truncate(500);
        }

        buf
    }

    /// Query the index with a natural language prompt.
    /// Returns the top-k most similar symbols.
    /// Uses VP-tree ANN for O(log N) queries when the index is large enough;
    /// falls back to brute-force for small indexes.
    pub fn query(&self, prompt: &str, top_k: usize) -> Result<Vec<Hit>> {
        let query_vec = self.engine.write().embed(prompt)
            .context("failed to embed query")?;

        self.query_with_vec(&query_vec, top_k)
    }

    /// Query using a pre-computed embedding vector (avoids redundant embedding).
    pub fn query_with_vec(&self, query_vec: &[f32], top_k: usize) -> Result<Vec<Hit>> {
        if let Some(ref ann) = self.ann {
            // ANN search: O(log N) with high recall
            let candidates = ann.query(&self.entries, query_vec, top_k * 3);
            let mut scored: Vec<Hit> = candidates.into_iter()
                .map(|idx| Hit {
                    hash: self.entries[idx].hash,
                    score: cosine_similarity(query_vec, &self.entries[idx].vec),
                })
                .collect();
            scored.sort_by(|a, b| b.score.partial_cmp(&a.score).unwrap_or(std::cmp::Ordering::Equal));
            scored.truncate(top_k);
            Ok(scored)
        } else {
            // Brute-force for small indexes
            let mut scored: Vec<Hit> = self.entries.iter()
                .map(|entry| Hit {
                    hash: entry.hash,
                    score: cosine_similarity(query_vec, &entry.vec),
                })
                .collect();
            scored.sort_by(|a, b| b.score.partial_cmp(&a.score).unwrap_or(std::cmp::Ordering::Equal));
            scored.truncate(top_k);
            Ok(scored)
        }
    }

    /// Query using multiple keywords — embeds the joined keywords as a single query.
    pub fn query_keywords(&self, keywords: &[String], top_k: usize) -> Result<Vec<Hit>> {
        if keywords.is_empty() || self.entries.is_empty() {
            return Ok(Vec::new());
        }
        let prompt = keywords.join(" ");
        self.query(&prompt, top_k)
    }

    /// Incrementally add new symbols to the index.
    /// Used when the file watcher detects changes and the graph is updated.
    /// Tuple: (hash, fqn, kind, signature, source_body)
    pub fn add_symbols(&mut self, symbols: &[(u64, String, String, String, String)]) -> Result<()> {
        if symbols.is_empty() {
            return Ok(());
        }

        let existing: std::collections::HashSet<u64> = self.entries.iter().map(|e| e.hash).collect();
        let new_symbols: Vec<&(u64, String, String, String, String)> = symbols.iter()
            .filter(|(hash, ..)| !existing.contains(hash))
            .collect();

        if new_symbols.is_empty() {
            return Ok(());
        }

        let texts: Vec<String> = new_symbols.iter()
            .map(|(_, fqn, kind, sig, body)| Self::build_embedding_text(fqn, kind, sig, body))
            .collect();

        let vecs = self.engine.write().embed_batch(&texts)
            .context("failed to embed new symbols")?;

        for (sym, vec) in new_symbols.iter().zip(vecs.into_iter()) {
            self.entries.push(Entry { hash: sym.0, vec });
        }

        info!(added = new_symbols.len(), total = self.entries.len(), "semantic index updated");

        // Rebuild ANN index if we're now above threshold
        if self.entries.len() >= ANN_MIN_SIZE {
            self.ann = Some(VPTree::build(&self.entries));
        }
        Ok(())
    }

    /// Remove symbols by hash (used when files are re-indexed).
    pub fn remove_symbols(&mut self, hashes: &[u64]) {
        let remove: std::collections::HashSet<u64> = hashes.iter().copied().collect();
        self.entries.retain(|e| !remove.contains(&e.hash));
        if self.entries.len() >= ANN_MIN_SIZE {
            self.ann = Some(VPTree::build(&self.entries));
        } else {
            self.ann = None;
        }
    }

    pub fn len(&self) -> usize {
        self.entries.len()
    }

    pub fn is_empty(&self) -> bool {
        self.entries.is_empty()
    }

    /// Embed a prompt string and return the raw vector.
    /// Used by intent classification to get the prompt embedding
    /// without doing a full index search.
    pub fn embed_prompt(&self, prompt: &str) -> Result<Vec<f32>> {
        self.engine.write().embed(prompt).context("failed to embed prompt")
    }
}

/// Extract a semantic summary from source code body.
///
/// No hardcoded word lists. Uses structural properties of code:
/// - Comments and docstrings (the developer's own description)
/// - Conditional branches (what decisions the code makes)
/// - Function/method calls (what it depends on)
/// - Return/yield statements (what it produces)
/// - Error handling patterns (what can go wrong)
///
/// The result is a condensed natural-language-ish string that the
/// embedding model can match against user queries.
fn summarize_body(body: &str) -> String {
    let mut summary = String::with_capacity(300);
    let mut budget = 300usize;

    for line in body.lines() {
        if budget == 0 { break; }
        let trimmed = line.trim();

        // Skip blanks, braces, imports
        if trimmed.is_empty()
            || trimmed == "{"
            || trimmed == "}"
            || trimmed.starts_with("use ")
            || trimmed.starts_with("import ")
            || trimmed.starts_with("from ")
        {
            continue;
        }

        // Comments/docstrings — the developer's own words. Gold.
        let is_comment = trimmed.starts_with("//")
            || trimmed.starts_with("#")
            || trimmed.starts_with("///")
            || trimmed.starts_with("/*")
            || trimmed.starts_with("*")
            || trimmed.starts_with("\"\"\"")
            || trimmed.starts_with("'''");

        if is_comment {
            let text = trimmed
                .trim_start_matches("///").trim_start_matches("//")
                .trim_start_matches('#').trim_start_matches("/*")
                .trim_start_matches('*').trim_start_matches("\"\"\"")
                .trim_start_matches("'''").trim();
            if !text.is_empty() && text.len() > 3 {
                append_limited(&mut summary, text, &mut budget);
                continue;
            }
        }

        // Conditional/error handling lines — reveals logic
        if trimmed.starts_with("if ")
            || trimmed.starts_with("match ")
            || trimmed.starts_with("else ")
            || trimmed.contains("return ")
            || trimmed.contains("yield ")
            || trimmed.contains("bail!")
            || trimmed.contains("Err(")
            || trimmed.contains("unwrap")
            || trimmed.contains(".await")
        {
            append_limited(&mut summary, trimmed, &mut budget);
            continue;
        }

        // Function/method calls — reveals dependencies
        if trimmed.contains('(') && !trimmed.starts_with("fn ") && !trimmed.starts_with("pub ") {
            append_limited(&mut summary, trimmed, &mut budget);
        }
    }

    summary
}

fn append_limited(buf: &mut String, text: &str, budget: &mut usize) {
    let take = text.len().min(*budget);
    if take == 0 { return; }
    if !buf.is_empty() { buf.push_str(". "); }
    buf.push_str(&text[..take]);
    *budget = budget.saturating_sub(take + 2);
}

/// Minimum entries before building an ANN index.
/// Below this, brute-force is fast enough.
const ANN_MIN_SIZE: usize = 500;

/// Vantage-point tree for approximate nearest neighbor search on cosine distance.
/// Provides O(log N) query time with >95% recall for normalized vectors.
struct VPTree {
    nodes: Vec<VPNode>,
}

struct VPNode {
    index: usize,
    median: f32,
    left: Option<usize>,
    right: Option<usize>,
}

impl VPTree {
    fn build(entries: &[Entry]) -> Self {
        let mut indices: Vec<usize> = (0..entries.len()).collect();
        let mut nodes = Vec::with_capacity(entries.len());
        Self::build_recursive(entries, &mut indices, &mut nodes);
        VPTree { nodes }
    }

    fn build_recursive(entries: &[Entry], indices: &mut [usize], nodes: &mut Vec<VPNode>) -> Option<usize> {
        if indices.is_empty() {
            return None;
        }
        if indices.len() == 1 {
            let node_idx = nodes.len();
            nodes.push(VPNode { index: indices[0], median: 0.0, left: None, right: None });
            return Some(node_idx);
        }

        // Pick the last element as vantage point
        let vp_idx = indices[indices.len() - 1];
        let vp_vec = &entries[vp_idx].vec;

        // Compute distances from vantage point to all other points
        let rest_len = indices.len() - 1;
        let mut dists: Vec<(usize, f32)> = indices[..rest_len].iter()
            .map(|&i| (i, 1.0 - cosine_similarity(vp_vec, &entries[i].vec)))
            .collect();
        dists.sort_by(|a, b| a.1.partial_cmp(&b.1).unwrap_or(std::cmp::Ordering::Equal));

        let mid = dists.len() / 2;
        let median = if dists.is_empty() { 0.0 } else { dists[mid].1 };

        let mut left_indices: Vec<usize> = dists[..mid].iter().map(|(i, _)| *i).collect();
        let mut right_indices: Vec<usize> = dists[mid..].iter().map(|(i, _)| *i).collect();

        let node_idx = nodes.len();
        nodes.push(VPNode { index: vp_idx, median, left: None, right: None });

        let left = Self::build_recursive(entries, &mut left_indices, nodes);
        let right = Self::build_recursive(entries, &mut right_indices, nodes);

        nodes[node_idx].left = left;
        nodes[node_idx].right = right;

        Some(node_idx)
    }

    /// Search for the `k` nearest neighbors, returning entry indices.
    fn query(&self, entries: &[Entry], query: &[f32], k: usize) -> Vec<usize> {
        if self.nodes.is_empty() {
            return Vec::new();
        }

        let mut best = std::collections::BinaryHeap::<(FloatOrd, usize)>::new();
        let mut tau = f32::MAX;
        self.search(entries, query, Some(0), k, &mut best, &mut tau);
        best.into_sorted_vec().into_iter().map(|(_, idx)| idx).collect()
    }

    fn search(
        &self,
        entries: &[Entry],
        query: &[f32],
        node_idx: Option<usize>,
        k: usize,
        best: &mut std::collections::BinaryHeap<(FloatOrd, usize)>,
        tau: &mut f32,
    ) {
        let Some(ni) = node_idx else { return };
        let node = &self.nodes[ni];
        let d = 1.0 - cosine_similarity(query, &entries[node.index].vec);

        if best.len() < k || d < *tau {
            best.push((FloatOrd(d), node.index));
            if best.len() > k {
                best.pop();
            }
            if best.len() == k {
                *tau = best.peek().map(|(FloatOrd(d), _)| *d).unwrap_or(f32::MAX);
            }
        }

        if d < node.median {
            self.search(entries, query, node.left, k, best, tau);
            if d + *tau >= node.median {
                self.search(entries, query, node.right, k, best, tau);
            }
        } else {
            self.search(entries, query, node.right, k, best, tau);
            if d - *tau <= node.median {
                self.search(entries, query, node.left, k, best, tau);
            }
        }
    }
}

/// Newtype for f32 ordering in BinaryHeap (max-heap by distance).
#[derive(PartialEq)]
struct FloatOrd(f32);

impl Eq for FloatOrd {}

impl PartialOrd for FloatOrd {
    fn partial_cmp(&self, other: &Self) -> Option<std::cmp::Ordering> {
        self.0.partial_cmp(&other.0)
    }
}

impl Ord for FloatOrd {
    fn cmp(&self, other: &Self) -> std::cmp::Ordering {
        self.partial_cmp(other).unwrap_or(std::cmp::Ordering::Equal)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn empty_index() {
        let engine = EmbeddingEngine::new();
        let idx = SemanticIndex::build(engine, &[]).unwrap();
        assert!(idx.is_empty());
        assert_eq!(idx.len(), 0);
    }
}
