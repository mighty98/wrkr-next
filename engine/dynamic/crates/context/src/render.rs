use wrkr_core::graph::Graph;
use wrkr_core::symbol::Symbol;
use wrkr_core::tier::Tier;

/// Legacy renderer: renders symbols at appropriate tiers into LLM-ready context strings.
/// Kept for backward compatibility and tests. The main pipeline uses `compile::compile`
/// which produces TOON-structured output; this struct is not used in the actual pipeline.
pub struct Renderer;

impl Renderer {
    /// Render a single symbol at the given tier.
    pub fn render(sym: &Symbol, tier: Tier, graph: &Graph) -> String {
        match tier {
            Tier::Target => Self::tier1(sym, graph),
            Tier::Direct => Self::tier2(sym),
            Tier::Transitive => Self::tier3(sym),
            Tier::Cochange => Self::tier4(sym),
            Tier::Deadend => sym.source(),
        }
    }

    /// Full source + metadata for the primary target.
    fn tier1(sym: &Symbol, graph: &Graph) -> String {
        let mut parts = Vec::new();

        let file_path = graph.file_path(sym.file_id).unwrap_or_default();
        parts.push(format!("// TARGET: {} [{}]", sym.name, health_label(sym)));
        parts.push(format!("// File: {} Lines {}-{}", file_path, sym.start, sym.end));

        if sym.bugs > 0 {
            parts.push(format!("// Bug-prone: {} past fixes", sym.bugs));
        }
        if sym.frequency > 2.0 {
            parts.push(format!("// Frequently changed: {:.1}x avg", sym.frequency));
        }

        parts.push(sym.source());
        parts.join("\n")
    }

    /// Signature + return type for direct dependencies.
    fn tier2(sym: &Symbol) -> String {
        let sig = sym.signature();
        if sig.is_empty() {
            format!("// DEP: {}", sym.name)
        } else {
            format!("// DEP: {}\n{}", sym.name, sig)
        }
    }

    /// Type signature only for transitive dependencies.
    fn tier3(sym: &Symbol) -> String {
        let sig = sym.signature();
        let first_line = sig.lines().next().unwrap_or(&sym.name);
        format!("// TRANSITIVE: {}", first_line)
    }

    /// Co-change hint.
    fn tier4(sym: &Symbol) -> String {
        format!("// CO-CHANGES: {} (changed together frequently)", sym.name)
    }

    /// Dead-end warning from session memory.
    pub fn deadend(message: &str) -> String {
        format!("// ALREADY TRIED (failed): {}", message)
    }

    /// Build full context from a tiered symbol list within a token budget.
    /// Pre-allocates output buffer and stops rendering once budget is hit.
    pub fn build(items: &[(Symbol, Tier)], graph: &Graph, max_bytes: usize) -> String {
        let mut output = String::with_capacity(max_bytes.min(64 * 1024));
        let mut used = 0;

        for (sym, tier) in items {
            // Estimate size before rendering to skip clearly over-budget items
            let estimate = match tier {
                Tier::Target => sym.source().len() + 100,
                Tier::Direct => 80,
                Tier::Transitive => 50,
                Tier::Cochange => 60,
                Tier::Deadend => 60,
            };

            if used + estimate > max_bytes + 200 {
                // Remaining items won't fit — stop early for Targets,
                // but cheaper tiers might still fit
                if *tier == Tier::Target {
                    continue;
                }
            }

            let rendered = Self::render(sym, *tier, graph);
            let size = rendered.len();

            if used + size > max_bytes {
                if *tier == Tier::Target {
                    continue;
                }
                break;
            }

            if !output.is_empty() {
                output.push_str("\n\n");
                used += 2;
            }
            output.push_str(&rendered);
            used += size;
        }

        output
    }
}

fn health_label(sym: &Symbol) -> &'static str {
    match sym.health {
        wrkr_core::symbol::Health::Stable => "STABLE",
        wrkr_core::symbol::Health::Volatile => "VOLATILE",
        wrkr_core::symbol::Health::Fragile => "FRAGILE",
        wrkr_core::symbol::Health::Deprecated => "DEPRECATED",
        wrkr_core::symbol::Health::New => "NEW",
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use wrkr_core::graph::Graph;
    use wrkr_core::symbol::{Health, Kind};
    use wrkr_core::tier::Tier;

    fn make_symbol(name: &str, fqn: &str, file_id: u32, start: u32, end: u32) -> Symbol {
        let mut sym = Symbol::new(
            name.to_string(),
            fqn.to_string(),
            Kind::Function,
            file_id,
            start,
            end,
        );
        sym.set_source("fn foo(x: i32) -> i32 { x + 1 }");
        sym.set_signature("fn foo(x: i32) -> i32");
        sym
    }

    fn make_graph_with_symbol() -> (Graph, Symbol) {
        let graph = Graph::new(64);
        let file_id = graph.register_file("src/lib.rs");
        let sym = make_symbol("foo", "crate::foo", file_id, 10, 15);
        graph.insert(sym.clone());
        (graph, sym)
    }

    #[test]
    fn render_tier_target_includes_metadata_and_source() {
        let (graph, sym) = make_graph_with_symbol();
        let out = Renderer::render(&sym, Tier::Target, &graph);
        assert!(out.contains("// TARGET: foo"), "expected TARGET header with name");
        assert!(out.contains("// File: src/lib.rs Lines 10-15"), "expected file path and line range");
        assert!(out.contains("fn foo(x: i32) -> i32 { x + 1 }"), "expected full source");
    }

    #[test]
    fn render_tier_target_shows_bug_prone_when_bugs_gt_zero() {
        let (graph, mut sym) = make_graph_with_symbol();
        sym.bugs = 3;
        let out = Renderer::render(&sym, Tier::Target, &graph);
        assert!(out.contains("// Bug-prone: 3 past fixes"), "expected bug annotation");
    }

    #[test]
    fn render_tier_target_shows_frequency_when_high() {
        let (graph, mut sym) = make_graph_with_symbol();
        sym.frequency = 5.0;
        let out = Renderer::render(&sym, Tier::Target, &graph);
        assert!(out.contains("// Frequently changed: 5.0x avg"), "expected frequency annotation");
    }

    #[test]
    fn render_tier_target_health_labels() {
        let (graph, mut sym) = make_graph_with_symbol();
        for (health, label) in [
            (Health::Stable, "STABLE"),
            (Health::Volatile, "VOLATILE"),
            (Health::Fragile, "FRAGILE"),
            (Health::Deprecated, "DEPRECATED"),
            (Health::New, "NEW"),
        ] {
            sym.health = health;
            let out = Renderer::render(&sym, Tier::Target, &graph);
            assert!(out.contains(label), "expected health label {} in output", label);
        }
    }

    #[test]
    fn render_tier_target_unknown_file_id_uses_empty_path() {
        let graph = Graph::new(64);
        let sym = make_symbol("orphan", "orphan::fn", 999, 1, 5);
        let out = Renderer::render(&sym, Tier::Target, &graph);
        assert!(out.contains("// TARGET: orphan"));
        assert!(out.contains("// File:  Lines 1-5"), "unknown file_id yields empty path");
    }

    #[test]
    fn render_tier_direct_with_signature() {
        let (graph, sym) = make_graph_with_symbol();
        let out = Renderer::render(&sym, Tier::Direct, &graph);
        assert_eq!(out, "// DEP: foo\nfn foo(x: i32) -> i32");
    }

    #[test]
    fn render_tier_direct_empty_signature() {
        let mut sym = make_symbol("bar", "bar", 0, 1, 2);
        sym.set_signature("");
        let graph = Graph::new(64);
        let out = Renderer::render(&sym, Tier::Direct, &graph);
        assert_eq!(out, "// DEP: bar");
    }

    #[test]
    fn render_tier_transitive_uses_first_line_of_signature() {
        let (graph, sym) = make_graph_with_symbol();
        let out = Renderer::render(&sym, Tier::Transitive, &graph);
        assert!(out.starts_with("// TRANSITIVE: "));
        assert!(out.contains("fn foo(x: i32) -> i32"));
    }

    #[test]
    fn render_tier_transitive_empty_signature_falls_back_to_name() {
        let mut sym = make_symbol("baz", "baz", 0, 1, 2);
        sym.set_signature("");
        let graph = Graph::new(64);
        let out = Renderer::render(&sym, Tier::Transitive, &graph);
        assert_eq!(out, "// TRANSITIVE: baz");
    }

    #[test]
    fn render_tier_cochange() {
        let (graph, sym) = make_graph_with_symbol();
        let out = Renderer::render(&sym, Tier::Cochange, &graph);
        assert_eq!(out, "// CO-CHANGES: foo (changed together frequently)");
    }

    #[test]
    fn render_tier_deadend_returns_raw_source() {
        let (graph, sym) = make_graph_with_symbol();
        let out = Renderer::render(&sym, Tier::Deadend, &graph);
        assert_eq!(out, "fn foo(x: i32) -> i32 { x + 1 }");
    }

    #[test]
    fn deadend_helper_formats_message() {
        let out = Renderer::deadend("tried X and it failed");
        assert_eq!(out, "// ALREADY TRIED (failed): tried X and it failed");
    }

    #[test]
    fn build_respects_byte_budget() {
        let (graph, sym) = make_graph_with_symbol();
        let items = vec![
            (sym.clone(), Tier::Target),
            (sym.clone(), Tier::Direct),
        ];
        let out = Renderer::build(&items, &graph, 100);
        assert!(out.len() <= 102, "output should stay within budget + separator");
    }

    #[test]
    fn build_empty_items_yields_empty_string() {
        let graph = Graph::new(64);
        let items: Vec<(Symbol, Tier)> = vec![];
        let out = Renderer::build(&items, &graph, 10000);
        assert_eq!(out, "");
    }

    #[test]
    fn build_joins_with_double_newline() {
        let (graph, sym) = make_graph_with_symbol();
        let items = vec![
            (sym.clone(), Tier::Direct),
            (sym.clone(), Tier::Cochange),
        ];
        let out = Renderer::build(&items, &graph, 500);
        assert!(out.contains("\n\n"), "items should be separated by double newline");
    }

    #[test]
    fn build_stops_when_target_exceeds_budget() {
        let (graph, mut sym) = make_graph_with_symbol();
        sym.set_source(&"x".repeat(500));
        let items = vec![(sym, Tier::Target)];
        let out = Renderer::build(&items, &graph, 100);
        assert!(out.len() < 600, "should truncate or skip oversized target");
    }
}
