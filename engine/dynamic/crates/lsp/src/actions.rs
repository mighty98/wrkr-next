//! Code actions: quick fixes and suppressions.

use tower_lsp::lsp_types::*;

/// Generate code actions for diagnostics in the requested range.
pub fn code_actions(params: &CodeActionParams, diagnostics: &[Diagnostic]) -> CodeActionResponse {
    let mut actions = Vec::new();
    let range = params.range;

    for diag in diagnostics {
        if !ranges_overlap(&diag.range, &range) {
            continue;
        }

        let rule_id = diag.code.as_ref().and_then(|c| match c {
            NumberOrString::String(s) => Some(s.clone()),
            NumberOrString::Number(n) => Some(n.to_string()),
        });

        let rule_id = match rule_id {
            Some(r) => r,
            None => continue,
        };

        let file = params.text_document.uri.to_string();
        let line = diag.range.start.line;

        // Suppress this finding (line-level)
        actions.push(CodeActionOrCommand::CodeAction(CodeAction {
            title: format!("wrkr: Suppress {} on this line", rule_id),
            kind: Some(CodeActionKind::QUICKFIX),
            diagnostics: Some(vec![diag.clone()]),
            command: Some(Command {
                title: format!("Suppress {}", rule_id),
                command: "wrkr.suppress".to_string(),
                arguments: Some(vec![
                    serde_json::json!(rule_id),
                    serde_json::json!(file),
                    serde_json::json!(line),
                ]),
            }),
            ..Default::default()
        }));

        // Suppress for entire file
        actions.push(CodeActionOrCommand::CodeAction(CodeAction {
            title: format!("wrkr: Suppress {} in this file", rule_id),
            kind: Some(CodeActionKind::QUICKFIX),
            diagnostics: Some(vec![diag.clone()]),
            command: Some(Command {
                title: format!("Suppress {} (file)", rule_id),
                command: "wrkr.suppressFile".to_string(),
                arguments: Some(vec![
                    serde_json::json!(rule_id),
                    serde_json::json!(file),
                ]),
            }),
            ..Default::default()
        }));
    }

    actions
}

fn ranges_overlap(a: &Range, b: &Range) -> bool {
    a.start.line <= b.end.line && b.start.line <= a.end.line
}
