//! Code lens: show proof status above each function.

use tower_lsp::lsp_types::*;

/// Generate code lenses showing proof status for each function in a file.
pub fn proof_lenses(uri: &Url, graph: &wrkr_core::Graph) -> Vec<CodeLens> {
    let file_path = match uri.to_file_path() {
        Ok(p) => p,
        Err(_) => return vec![],
    };

    let file_str = match file_path.to_str() {
        Some(s) => s,
        None => return vec![],
    };

    let mut lenses = Vec::new();

    for sym in graph.all_symbols() {
        let sym_file = graph.file_path(sym.file_id).unwrap_or_default();
        if sym_file != file_str {
            continue;
        }

        if !matches!(
            sym.kind,
            wrkr_core::symbol::Kind::Function
                | wrkr_core::symbol::Kind::Method
        ) {
            continue;
        }

        let line = if sym.start > 0 { sym.start - 1 } else { 0 };

        let label = format!(
            "wrkr: {} | deps: {} | hash: {:08x}",
            format!("{:?}", sym.kind).to_lowercase(),
            sym.deps().len(),
            sym.hash as u32,
        );

        lenses.push(CodeLens {
            range: Range {
                start: Position { line, character: 0 },
                end: Position { line, character: 0 },
            },
            command: Some(Command {
                title: label,
                command: String::new(),
                arguments: None,
            }),
            data: None,
        });
    }

    lenses
}
