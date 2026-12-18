use regex::Regex;
use std::sync::LazyLock;

/// A file reference extracted from the prompt.
#[derive(Debug, Clone)]
pub struct FileRef {
    pub raw: String,
    /// Multiple line numbers when user references several lines (e.g. "line 10", "line 20").
    pub lines: Vec<u32>,
}

/// A fenced or indented code block from the prompt.
#[derive(Debug, Clone)]
pub struct CodeBlock {
    pub content: String,
    pub lang: Option<String>,
}

/// A stack-trace frame parsed from the prompt.
#[derive(Debug, Clone)]
pub struct ErrorFrame {
    pub function: Option<String>,
    pub file: Option<String>,
    pub line: Option<u32>,
}

/// Structured atoms extracted from a raw prompt.
///
/// The decomposer does NOT classify the prompt into a "type." It extracts
/// every signal atom it can find — file paths, code blocks, error frames,
/// line refs, symbol-like tokens — and leaves everything else as natural
/// text for the semantic pipeline. If the prompt contains no structured
/// atoms, `natural_text` is the full prompt and the pipeline behaves
/// identically to before.
#[derive(Debug, Clone)]
pub struct PromptAtoms {
    pub file_refs: Vec<FileRef>,
    pub code_blocks: Vec<CodeBlock>,
    pub error_frames: Vec<ErrorFrame>,
    pub symbol_refs: Vec<String>,
    pub natural_text: String,
}

// ── Regex patterns (compiled once) ──────────────────────────────────────

static RE_FILE_PATH: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(
        r"(?:@|^|\s)((?:[a-zA-Z0-9_.\-]+/)+[a-zA-Z0-9_.\-]+\.[a-zA-Z]{1,10})(?::(\d+))?",
    )
    .unwrap()
});

static RE_FILE_BARE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?:^|\s)([a-zA-Z0-9_\-]+\.(?:rs|py|ts|tsx|js|jsx|go|java|c|cpp|h|hpp|rb|ex|exs|kt|swift|toml|json|yaml|yml|md|sql|sh|bash|css|scss|html))(?::(\d+))?").unwrap()
});

static RE_LINE_REF: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?i)(?:line\s*|L)(\d+)").unwrap()
});

// Rust panic: panicked at 'msg', src/file.rs:42:5
static RE_RUST_PANIC: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"panicked at '([^']*)',\s*([^:]+):(\d+)").unwrap()
});

// JS/Node: at functionName (file:line:col) or at file:line:col
static RE_JS_FRAME: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"at\s+(?:([a-zA-Z0-9_.<>\[\]]+)\s+\()?([^:)\s]+):(\d+)(?::\d+)?\)?").unwrap()
});

// Python: File "path", line N, in function
static RE_PY_FRAME: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r#"File "([^"]+)",\s*line\s*(\d+)(?:,\s*in\s+([a-zA-Z0-9_]+))?"#).unwrap()
});

// Go: goroutine ... \n path/file.go:42
static RE_GO_FRAME: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"([a-zA-Z0-9_/.\-]+\.go):(\d+)").unwrap()
});

// Java: at package.Class.method(File.java:42)
static RE_JAVA_FRAME: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"at\s+([\w.$]+)\(([^:]+):(\d+)\)").unwrap()
});

// CamelCase or snake_case identifiers (potential symbol names)
static RE_SYMBOL_LIKE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"\b([A-Z][a-zA-Z0-9]*(?:[A-Z][a-z][a-zA-Z0-9]*)+|[a-z][a-z0-9]*(?:_[a-z0-9]+)+)\b")
        .unwrap()
});

/// Decompose a raw user prompt into structured signal atoms.
///
/// Universal: if nothing structured is found, `natural_text` contains the
/// full prompt and every other field is empty.
pub fn decompose(raw: &str) -> PromptAtoms {
    let mut file_refs = Vec::new();
    let mut code_blocks = Vec::new();
    let mut error_frames = Vec::new();
    let mut symbol_refs = Vec::new();

    // Track which byte ranges have been consumed by structured extraction
    // so we can build natural_text from the remainder.
    let mut consumed: Vec<(usize, usize)> = Vec::new();

    // ── 1. Extract fenced code blocks ───────────────────────────────────
    extract_code_blocks(raw, &mut code_blocks, &mut consumed);

    // ── 2. Extract error/stack frames ───────────────────────────────────
    extract_error_frames(raw, &mut error_frames, &mut consumed);

    // ── 3. Extract file references (including inline :line) ─────────────
    extract_file_refs(raw, &mut file_refs, &mut consumed);

    // ── 4. Extract standalone line refs ─────────────────────────────────
    extract_line_refs(raw, &mut file_refs);

    // ── 5. Extract symbol-like tokens ───────────────────────────────────
    extract_symbol_refs(raw, &mut symbol_refs, &consumed);

    // ── 6. Build natural text from unconsumed regions ───────────────────
    let natural_text = build_natural_text(raw, &consumed);

    PromptAtoms {
        file_refs,
        code_blocks,
        error_frames,
        symbol_refs,
        natural_text,
    }
}

fn extract_code_blocks(raw: &str, blocks: &mut Vec<CodeBlock>, consumed: &mut Vec<(usize, usize)>) {
    let mut search_from = 0;
    while let Some(start) = raw[search_from..].find("```") {
        let abs_start = search_from + start;
        let after_fence = abs_start + 3;

        // Find the language tag (rest of the opening line)
        let line_end = raw[after_fence..].find('\n').map(|i| after_fence + i).unwrap_or(raw.len());
        let lang_tag = raw[after_fence..line_end].trim();
        let lang = if lang_tag.is_empty() { None } else { Some(lang_tag.to_string()) };

        // Find closing fence
        let content_start = line_end + 1;
        if content_start >= raw.len() {
            break;
        }

        if let Some(end) = raw[content_start..].find("```") {
            let content_end = content_start + end;
            let content = raw[content_start..content_end].trim().to_string();
            if !content.is_empty() {
                blocks.push(CodeBlock { content, lang });
            }
            let block_end = content_end + 3;
            consumed.push((abs_start, block_end));
            search_from = block_end;
        } else {
            // Unclosed fence — take everything after as code
            let content = raw[content_start..].trim().to_string();
            if !content.is_empty() {
                blocks.push(CodeBlock { content, lang });
            }
            consumed.push((abs_start, raw.len()));
            break;
        }
    }
}

fn extract_error_frames(raw: &str, frames: &mut Vec<ErrorFrame>, consumed: &mut Vec<(usize, usize)>) {
    for cap in RE_RUST_PANIC.captures_iter(raw) {
        let m = cap.get(0).unwrap();
        frames.push(ErrorFrame {
            function: None,
            file: Some(cap[2].to_string()),
            line: cap[3].parse().ok(),
        });
        consumed.push((m.start(), m.end()));
    }

    for cap in RE_PY_FRAME.captures_iter(raw) {
        let m = cap.get(0).unwrap();
        frames.push(ErrorFrame {
            function: cap.get(3).map(|m| m.as_str().to_string()),
            file: Some(cap[1].to_string()),
            line: cap[2].parse().ok(),
        });
        consumed.push((m.start(), m.end()));
    }

    for cap in RE_JS_FRAME.captures_iter(raw) {
        let m = cap.get(0).unwrap();
        frames.push(ErrorFrame {
            function: cap.get(1).map(|m| m.as_str().to_string()),
            file: Some(cap[2].to_string()),
            line: cap[3].parse().ok(),
        });
        consumed.push((m.start(), m.end()));
    }

    for cap in RE_GO_FRAME.captures_iter(raw) {
        let m = cap.get(0).unwrap();
        frames.push(ErrorFrame {
            function: None,
            file: Some(cap[1].to_string()),
            line: cap[2].parse().ok(),
        });
        consumed.push((m.start(), m.end()));
    }

    for cap in RE_JAVA_FRAME.captures_iter(raw) {
        let m = cap.get(0).unwrap();
        let fqn = &cap[1];
        let func = fqn.rsplit('.').next().map(|s| s.to_string());
        frames.push(ErrorFrame {
            function: func,
            file: Some(cap[2].to_string()),
            line: cap[3].parse().ok(),
        });
        consumed.push((m.start(), m.end()));
    }
}

fn extract_file_refs(raw: &str, refs: &mut Vec<FileRef>, consumed: &mut Vec<(usize, usize)>) {
    for cap in RE_FILE_PATH.captures_iter(raw) {
        let m = cap.get(1).unwrap();
        if is_in_consumed(m.start(), consumed) {
            continue;
        }
        let line = cap.get(2).and_then(|m| m.as_str().parse().ok());
        refs.push(FileRef {
            raw: cap[1].to_string(),
            lines: line.map(|l| vec![l]).unwrap_or_default(),
        });
        consumed.push((m.start(), cap.get(0).unwrap().end()));
    }

    for cap in RE_FILE_BARE.captures_iter(raw) {
        let m = cap.get(1).unwrap();
        if is_in_consumed(m.start(), consumed) {
            continue;
        }
        let line = cap.get(2).and_then(|m| m.as_str().parse().ok());
        let path = cap[1].to_string();
        if !refs.iter().any(|r| r.raw == path) {
            refs.push(FileRef {
                raw: path,
                lines: line.map(|l| vec![l]).unwrap_or_default(),
            });
            consumed.push((m.start(), cap.get(0).unwrap().end()));
        }
    }
}

fn extract_line_refs(raw: &str, file_refs: &mut Vec<FileRef>) {
    for cap in RE_LINE_REF.captures_iter(raw) {
        let line: u32 = match cap[1].parse() {
            Ok(l) => l,
            Err(_) => continue,
        };
        // Associate with the most recent file ref — push to its lines vec
        if let Some(fref) = file_refs.last_mut() {
            fref.lines.push(line);
        }
    }
}

fn extract_symbol_refs(raw: &str, symbols: &mut Vec<String>, consumed: &[(usize, usize)]) {
    let mut seen = std::collections::HashSet::new();
    for cap in RE_SYMBOL_LIKE.captures_iter(raw) {
        let m = cap.get(1).unwrap();
        if is_in_consumed(m.start(), consumed) {
            continue;
        }
        let name = m.as_str().to_string();
        if name.len() >= 3 && seen.insert(name.clone()) {
            symbols.push(name);
        }
    }
}

fn build_natural_text(raw: &str, consumed: &[(usize, usize)]) -> String {
    if consumed.is_empty() {
        return raw.to_string();
    }

    let mut sorted = consumed.to_vec();
    sorted.sort_by_key(|&(start, _)| start);

    // Merge overlapping ranges
    let mut merged: Vec<(usize, usize)> = Vec::new();
    for (start, end) in sorted {
        if let Some(last) = merged.last_mut() {
            if start <= last.1 {
                last.1 = last.1.max(end);
                continue;
            }
        }
        merged.push((start, end));
    }

    let mut parts = Vec::new();
    let mut cursor = 0;
    for (start, end) in merged {
        if cursor < start {
            parts.push(&raw[cursor..start]);
        }
        cursor = end;
    }
    if cursor < raw.len() {
        parts.push(&raw[cursor..]);
    }

    let joined = parts.join(" ");
    // Clean up multiple spaces and trim
    let cleaned: String = joined.split_whitespace().collect::<Vec<_>>().join(" ");
    cleaned
}

fn is_in_consumed(pos: usize, consumed: &[(usize, usize)]) -> bool {
    consumed.iter().any(|&(start, end)| pos >= start && pos < end)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn extract_file_path_with_line() {
        let atoms = decompose("fix the bug in crates/proxy/src/handler.rs:142");
        assert_eq!(atoms.file_refs.len(), 1);
        assert_eq!(atoms.file_refs[0].raw, "crates/proxy/src/handler.rs");
        assert_eq!(atoms.file_refs[0].lines, vec![142]);
    }

    #[test]
    fn extract_bare_filename() {
        let atoms = decompose("check handler.rs for issues");
        assert_eq!(atoms.file_refs.len(), 1);
        assert_eq!(atoms.file_refs[0].raw, "handler.rs");
    }

    #[test]
    fn extract_multiple_line_refs_same_file() {
        let atoms = decompose("see handler.rs line 10 and line 20 for the bug");
        assert_eq!(atoms.file_refs.len(), 1);
        assert_eq!(atoms.file_refs[0].raw, "handler.rs");
        assert_eq!(atoms.file_refs[0].lines, vec![10, 20]);
    }

    #[test]
    fn extract_fenced_code_block() {
        let atoms = decompose("look at this:\n```rust\nfn main() {}\n```\nwhat's wrong?");
        assert_eq!(atoms.code_blocks.len(), 1);
        assert_eq!(atoms.code_blocks[0].content, "fn main() {}");
        assert_eq!(atoms.code_blocks[0].lang.as_deref(), Some("rust"));
        assert!(atoms.natural_text.contains("look at this"));
        assert!(atoms.natural_text.contains("what's wrong?"));
    }

    #[test]
    fn extract_rust_panic() {
        let atoms = decompose("thread 'main' panicked at 'index out of bounds', src/graph.rs:247:5");
        assert_eq!(atoms.error_frames.len(), 1);
        assert_eq!(atoms.error_frames[0].file.as_deref(), Some("src/graph.rs"));
        assert_eq!(atoms.error_frames[0].line, Some(247));
    }

    #[test]
    fn extract_python_traceback() {
        let atoms = decompose(r#"File "app/auth.py", line 42, in validate_token"#);
        assert_eq!(atoms.error_frames.len(), 1);
        assert_eq!(atoms.error_frames[0].file.as_deref(), Some("app/auth.py"));
        assert_eq!(atoms.error_frames[0].line, Some(42));
        assert_eq!(atoms.error_frames[0].function.as_deref(), Some("validate_token"));
    }

    #[test]
    fn extract_js_stack_frame() {
        let atoms = decompose("at processRequest (src/handler.js:55:12)");
        assert_eq!(atoms.error_frames.len(), 1);
        assert_eq!(atoms.error_frames[0].function.as_deref(), Some("processRequest"));
        assert_eq!(atoms.error_frames[0].file.as_deref(), Some("src/handler.js"));
        assert_eq!(atoms.error_frames[0].line, Some(55));
    }

    #[test]
    fn extract_symbol_refs() {
        let atoms = decompose("the SemanticIndex is broken and resolve_prompt fails");
        assert!(atoms.symbol_refs.contains(&"SemanticIndex".to_string()));
        assert!(atoms.symbol_refs.contains(&"resolve_prompt".to_string()));
    }

    #[test]
    fn pure_natural_language_passthrough() {
        let atoms = decompose("explain how authentication works in this project");
        assert!(atoms.file_refs.is_empty());
        assert!(atoms.code_blocks.is_empty());
        assert!(atoms.error_frames.is_empty());
        assert_eq!(atoms.natural_text, "explain how authentication works in this project");
    }

    #[test]
    fn mixed_prompt() {
        let prompt = "fix the crash in crates/proxy/src/handler.rs:142\n\n\
                       ```rust\nlet x = vec![1,2,3];\nx[5];\n```\n\n\
                       thread 'main' panicked at 'index out of bounds', src/handler.rs:142:5";
        let atoms = decompose(prompt);
        assert!(atoms.file_refs.iter().any(|f| f.raw.contains("handler.rs")),
            "should extract handler.rs file ref: {:?}", atoms.file_refs);
        assert!(atoms.code_blocks.iter().any(|c| c.content.contains("vec!")),
            "should extract rust code block with vec!: {:?}", atoms.code_blocks);
        assert!(atoms.error_frames.iter().any(|e|
            e.file.as_deref().map_or(false, |f| f.contains("handler.rs"))
            || e.function.as_deref().map_or(false, |f| f.contains("main"))
        ), "should extract panic frame: {:?}", atoms.error_frames);
        assert!(!atoms.natural_text.is_empty(),
            "should have natural text from 'fix the crash...'");
    }
}
