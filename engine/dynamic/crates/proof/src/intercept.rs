use crate::scheduler::{FuzzPriority, ProofScheduler};
use crate::status::ProofState;
use crate::store::ProofStore;

use wrkr_parser::Language;

/// Represents a code block extracted from an LLM response.
#[derive(Debug, Clone)]
pub struct ExtractedBlock {
    pub code: String,
    pub lang: Option<Language>,
    pub function_names: Vec<String>,
    pub byte_offset: usize,
}

/// Extract code blocks from an LLM response (markdown fenced blocks).
pub fn extract_code_blocks(response: &str) -> Vec<ExtractedBlock> {
    let mut blocks = Vec::new();
    let mut chars = response.char_indices().peekable();
    let mut in_block = false;
    let mut block_start = 0;
    let mut block_lang: Option<Language> = None;
    let mut fence_start = 0;

    while let Some((i, c)) = chars.next() {
        if c == '`' && !in_block {
            // Check for ```
            let rest = &response[i..];
            if rest.starts_with("```") {
                in_block = true;
                fence_start = i;
                // Skip the backticks
                let after_fence = &rest[3..];
                let lang_end = after_fence.find('\n').unwrap_or(after_fence.len());
                let lang_hint = after_fence[..lang_end].trim();
                block_lang = detect_language(lang_hint);
                block_start = i + 3 + lang_end + 1;
                // Advance past the language line
                for _ in 0..(3 + lang_end) {
                    chars.next();
                }
            }
        } else if c == '`' && in_block {
            let rest = &response[i..];
            if rest.starts_with("```") {
                let code = &response[block_start..i];
                if !code.trim().is_empty() {
                    let function_names = extract_function_names(code, block_lang);
                    blocks.push(ExtractedBlock {
                        code: code.to_string(),
                        lang: block_lang,
                        function_names,
                        byte_offset: fence_start,
                    });
                }
                in_block = false;
                chars.next();
                chars.next();
            }
        }
    }

    blocks
}

fn detect_language(hint: &str) -> Option<Language> {
    match hint.to_lowercase().as_str() {
        "rust" | "rs" => Some(Language::Rust),
        "python" | "py" => Some(Language::Python),
        "typescript" | "ts" => Some(Language::TypeScript),
        "javascript" | "js" | "jsx" => Some(Language::TypeScript),
        "tsx" => Some(Language::Tsx),
        "go" | "golang" => Some(Language::Go),
        "java" => Some(Language::Java),
        "c" => Some(Language::C),
        "cpp" | "c++" | "cxx" | "cc" => Some(Language::Cpp),
        "html" | "htm" => Some(Language::Html),
        _ => None,
    }
}

/// Use tree-sitter to find function/method names in a code block.
fn extract_function_names(code: &str, lang: Option<Language>) -> Vec<String> {
    let Some(lang) = lang else { return vec![] };
    let grammar = lang.grammar();
    let mut parser = tree_sitter::Parser::new();
    if parser.set_language(&grammar).is_err() {
        return vec![];
    }
    let Some(tree) = parser.parse(code.as_bytes(), None) else {
        return vec![];
    };
    let mut names = Vec::new();
    collect_fn_names(tree.root_node(), code, &mut names);
    names
}

fn collect_fn_names(node: tree_sitter::Node, src: &str, out: &mut Vec<String>) {
    let kind = node.kind();
    let is_fn = matches!(kind,
        "function_item" | "function_definition" | "method_definition" |
        "function_declaration" | "method_declaration" | "arrow_function" |
        "function_def" | "func_literal" | "impl_item" |
        "method" | "singleton_method"
    );

    if is_fn {
        if let Some(name_node) = node.child_by_field_name("name") {
            let name = &src[name_node.byte_range()];
            if !name.is_empty() {
                out.push(name.to_string());
            }
        }
    }

    for i in 0..node.child_count() {
        if let Some(child) = node.child(i as u32) {
            collect_fn_names(child, src, out);
        }
    }
}

/// Annotate an LLM response with proof status markers.
/// Returns the response with inline annotations like `[wrkr: ✓ proven]` or `[wrkr: ⚠ untested]`.
pub fn annotate_response(response: &str, store: &ProofStore) -> String {
    let blocks = extract_code_blocks(response);
    if blocks.is_empty() {
        return response.to_string();
    }

    let mut result = response.to_string();
    // Process blocks in reverse order so byte offsets remain valid
    for block in blocks.iter().rev() {
        let end_pos = find_closing_fence(&result, block.byte_offset);
        if let Some(end) = end_pos {
            let mut annotation = String::new();
            for name in &block.function_names {
                let status = store.status_by_name(name);
                let icon = match status {
                    Some(s) => match s.state {
                        ProofState::Proven => "✓ proven",
                        ProofState::Failed => "✗ bug found",
                        ProofState::Proving => "⟳ testing",
                        ProofState::Stale => "△ stale",
                        ProofState::Untested => "⚠ untested",
                    },
                    None => "⚠ untested",
                };
                annotation.push_str(&format!("\n<!-- wrkr:{} {} -->", name, icon));
            }
            result.insert_str(end + 3, &annotation);
        }
    }

    result
}

fn find_closing_fence(text: &str, start: usize) -> Option<usize> {
    let after_open = text[start..].find('\n')? + start + 1;
    text[after_open..].find("```").map(|p| after_open + p)
}

/// Schedule all extracted code blocks for fuzzing.
pub fn schedule_llm_blocks(
    blocks: &[ExtractedBlock],
    scheduler: &mut ProofScheduler,
    store: &ProofStore,
) {
    for block in blocks {
        for name in &block.function_names {
            if let Some(status) = store.status_by_name(name) {
                let hash = status.symbol_hash();
                store.mark_ai_generated(hash);
                scheduler.enqueue(hash, FuzzPriority::LlmGenerated);
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn extracts_rust_code_block() {
        let response = r#"Here's a function:

```rust
fn add(a: i32, b: i32) -> i32 {
    a + b
}
```

That should work."#;
        let blocks = extract_code_blocks(response);
        assert_eq!(blocks.len(), 1);
        assert_eq!(blocks[0].lang, Some(Language::Rust));
        assert!(blocks[0].function_names.contains(&"add".to_string()));
    }

    #[test]
    fn extracts_multiple_blocks() {
        let response = r#"
```python
def greet(name):
    return f"Hello {name}"
```

And also:

```rust
fn multiply(x: f64, y: f64) -> f64 {
    x * y
}
```
"#;
        let blocks = extract_code_blocks(response);
        assert_eq!(blocks.len(), 2);
    }

    #[test]
    fn empty_response_no_blocks() {
        assert!(extract_code_blocks("no code here").is_empty());
    }

    #[test]
    fn detects_language() {
        assert_eq!(detect_language("rust"), Some(Language::Rust));
        assert_eq!(detect_language("Python"), Some(Language::Python));
        assert_eq!(detect_language("ts"), Some(Language::TypeScript));
        assert_eq!(detect_language("unknown"), None);
    }
}
