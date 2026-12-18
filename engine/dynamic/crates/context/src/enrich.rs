use wrkr_core::graph::Graph;
use wrkr_core::symbol::{Annotation, Symbol};
use crate::resolve::ResolvedItem;

/// An enriched symbol: the resolved symbol plus computed annotations.
#[derive(Debug, Clone)]
pub struct EnrichedItem {
    pub resolved: ResolvedItem,
    pub symbol: Symbol,
    pub annotations: Vec<Annotation>,
    pub call_chain: Vec<String>,
    pub module_role: ModuleRole,
    pub dedup: bool,
}

/// High-level role of a symbol in the codebase, inferred from graph position.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ModuleRole {
    /// Has incoming callers but no outgoing deps — a public entry point (handler, main, etc.).
    EntryPoint,
    /// Leaf callee: has outgoing deps but no incoming callers — called but never calls others.
    LeafCallee,
    Utility,
    DataModel,
    Test,
    Internal,
}

/// Enrich resolved symbols with security annotations, structural context,
/// and deduplication markers.
pub fn enrich(
    items: &[ResolvedItem],
    graph: &Graph,
    code_blocks: &[crate::atoms::CodeBlock],
) -> Vec<EnrichedItem> {
    let mut result = Vec::with_capacity(items.len());

    for item in items {
        let sym = match graph.get(item.hash) {
            Some(s) => s.clone(),
            None => continue,
        };

        let annotations = sym.annotations.clone();
        let call_chain = build_call_chain(graph, &sym, 3);
        let module_role = infer_module_role(graph, &sym);
        let dedup = is_duplicate_of_paste(&sym, code_blocks);

        result.push(EnrichedItem {
            resolved: item.clone(),
            symbol: sym,
            annotations,
            call_chain,
            module_role,
            dedup,
        });
    }

    result
}

/// Build an upward call chain: who calls this symbol, up to `depth` levels.
/// Follows the highest-weight incoming edge at each step (most important caller),
/// with tie-break preferring callers in the same file.
fn build_call_chain(graph: &Graph, sym: &Symbol, depth: usize) -> Vec<String> {
    let mut chain = Vec::new();
    let mut current_hash = sym.hash;
    let mut visited = std::collections::HashSet::new();
    visited.insert(current_hash);

    for _ in 0..depth {
        let current = match graph.get(current_hash) {
            Some(s) => s,
            None => break,
        };
        let current_file_id = current.file_id;

        let best_caller = current.incoming.iter()
            .filter(|e| !e.kind.is_statistical() && !visited.contains(&e.target))
            .max_by(|a, b| {
                let a_same_file = graph.get(a.target).map_or(false, |s| s.file_id == current_file_id);
                let b_same_file = graph.get(b.target).map_or(false, |s| s.file_id == current_file_id);
                a.weight.cmp(&b.weight)
                    .then(a_same_file.cmp(&b_same_file))
            });

        match best_caller {
            Some(edge) => {
                let caller_hash = edge.target;
                if !visited.insert(caller_hash) {
                    break;
                }
                if let Some(caller) = graph.get(caller_hash) {
                    chain.push(caller.name.clone());
                    current_hash = caller_hash;
                } else {
                    break;
                }
            }
            None => break,
        }
    }

    chain
}

/// Infer a symbol's role from its graph position.
fn infer_module_role(graph: &Graph, sym: &Symbol) -> ModuleRole {
    use wrkr_core::symbol::Kind;

    let name_lower = sym.name.to_lowercase();
    if name_lower.starts_with("test_") || name_lower.ends_with("_test") || name_lower.contains("test") {
        if sym.kind == Kind::Function || sym.kind == Kind::Method {
            return ModuleRole::Test;
        }
    }

    let file_path = graph.file_path(sym.file_id).unwrap_or_default();
    if file_path.contains("/test") || file_path.contains("_test.") || file_path.contains("tests/") {
        return ModuleRole::Test;
    }

    // Entry points: have incoming callers but few/no outgoing deps (handlers, main, etc.)
    if !sym.dependents().is_empty() && sym.deps().is_empty() {
        return ModuleRole::EntryPoint;
    }

    // Leaf callees: have outgoing deps but no one calls them
    if sym.dependents().is_empty() && !sym.deps().is_empty() {
        return ModuleRole::LeafCallee;
    }

    // Data models: structs/classes with mostly property-type deps
    if matches!(sym.kind, Kind::Struct | Kind::Class | Kind::Enum) {
        return ModuleRole::DataModel;
    }

    // Utility: many dependents (widely used)
    if sym.dependents().len() > 5 {
        return ModuleRole::Utility;
    }

    ModuleRole::Internal
}

/// Check if a symbol's source substantially overlaps with a user-pasted code block.
fn is_duplicate_of_paste(sym: &Symbol, code_blocks: &[crate::atoms::CodeBlock]) -> bool {
    let source = sym.source();
    if source.is_empty() || code_blocks.is_empty() {
        return false;
    }

    let source_trimmed: String = source.split_whitespace().collect();
    if source_trimmed.len() < 20 {
        return false;
    }

    for block in code_blocks {
        let block_trimmed: String = block.content.split_whitespace().collect();
        if block_trimmed.len() < 20 {
            continue;
        }

        // Check overlap: if >80% of the shorter string is contained in the longer
        let (shorter, longer) = if source_trimmed.len() < block_trimmed.len() {
            (&source_trimmed, &block_trimmed)
        } else {
            (&block_trimmed, &source_trimmed)
        };

        if longer.contains(shorter.as_str()) {
            return true;
        }

        // Fallback: check line-by-line overlap ratio
        let source_lines: Vec<&str> = source.lines().map(|l| l.trim()).filter(|l| !l.is_empty()).collect();
        let block_lines: Vec<&str> = block.content.lines().map(|l| l.trim()).filter(|l| !l.is_empty()).collect();

        if source_lines.is_empty() || block_lines.is_empty() {
            continue;
        }

        let matching = source_lines.iter()
            .filter(|line| block_lines.contains(line))
            .count();

        let overlap = matching as f64 / source_lines.len().min(block_lines.len()) as f64;
        if overlap > 0.8 {
            return true;
        }
    }

    false
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn module_role_test_detection() {
        let g = Graph::new(64);
        let fid = g.register_file("tests/auth_test.rs");
        let sym = Symbol::new(
            "test_login".into(), "auth::test_login".into(),
            wrkr_core::symbol::Kind::Function, fid, 1, 10,
        );
        g.insert(sym.clone());
        assert_eq!(infer_module_role(&g, &sym), ModuleRole::Test);
    }
}
