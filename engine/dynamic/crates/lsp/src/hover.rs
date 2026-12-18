//! Hover provider: show taint chain, proof status, and symbol info.

use tower_lsp::lsp_types::*;

/// Provide hover information with taint chain and proof status.
pub fn taint_hover(
    uri: &Url,
    position: Position,
    graph: &wrkr_core::Graph,
) -> Option<Hover> {
    let file_path = uri.to_file_path().ok()?;
    let file_str = file_path.to_str()?;

    let line = position.line + 1; // LSP is 0-based, wrkr is 1-based

    let all_syms = graph.all_symbols();
    let sym = all_syms.iter().find(|s| {
        let sym_file = graph.file_path(s.file_id).unwrap_or_default();
        sym_file == file_str && s.start <= line && line <= s.end
    })?;

    let mut parts = Vec::new();

    parts.push(format!("**{}** `{:?}`", sym.fqn, sym.kind));
    parts.push(format!("Hash: `{:016x}`", sym.hash));

    let deps: Vec<_> = all_syms.iter()
        .filter(|s| sym.deps().contains(&s.hash))
        .map(|s| format!("  - `{}`", s.fqn))
        .collect();
    if !deps.is_empty() {
        parts.push(format!("\n**Dependencies** ({})", deps.len()));
        parts.extend(deps.into_iter().take(10));
    }

    let callers: Vec<_> = all_syms.iter()
        .filter(|s| s.deps().contains(&sym.hash))
        .map(|s| format!("  - `{}`", s.fqn))
        .collect();
    if !callers.is_empty() {
        parts.push(format!("\n**Callers** ({})", callers.len()));
        parts.extend(callers.into_iter().take(10));
    }

    let content = parts.join("\n");

    Some(Hover {
        contents: HoverContents::Markup(MarkupContent {
            kind: MarkupKind::Markdown,
            value: content,
        }),
        range: Some(Range {
            start: Position { line: position.line, character: 0 },
            end: Position { line: position.line, character: 200 },
        }),
    })
}
