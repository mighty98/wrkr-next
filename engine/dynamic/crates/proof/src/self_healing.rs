//! Self-Healing Context (Layer 10)
//!
//! Detects hallucinations in LLM responses by cross-referencing with
//! the symbol graph. When the LLM references a function that doesn't
//! exist, uses a wrong API signature, or imports a non-existent module,
//! wrkr detects and corrects it in-flight.

use wrkr_core::graph::Graph;
use wrkr_core::symbol::Kind;
use std::collections::HashMap;

/// Result of healing an LLM response.
#[derive(Debug, Clone)]
pub struct HealResult {
    /// Whether any corrections were made
    pub healed: bool,
    /// The corrected content (same as input if no corrections)
    pub content: String,
    /// List of corrections applied
    pub corrections: Vec<Correction>,
    /// Hallucination patterns detected (for future prevention)
    pub patterns: Vec<HallucinationPattern>,
}

#[derive(Debug, Clone)]
pub struct Correction {
    pub kind: CorrectionKind,
    pub original: String,
    pub corrected: String,
    pub confidence: f32,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum CorrectionKind {
    NonExistentSymbol,
    WrongSignature,
    WrongImportPath,
    WrongReturnType,
    NonExistentFile,
}

#[derive(Debug, Clone)]
pub struct HallucinationPattern {
    pub pattern: String,
    pub frequency: u32,
}

/// Heal an LLM response by checking all referenced symbols against the graph.
pub fn heal_response(content: &str, graph: &Graph) -> HealResult {
    let mut corrections = Vec::new();
    let mut healed_content = content.to_string();
    let mut patterns: HashMap<String, u32> = HashMap::new();

    let code_blocks = extract_code_sections(content);

    for block in &code_blocks {
        // Check function references
        let fn_corrections = check_function_references(block, graph);
        for correction in fn_corrections {
            if correction.confidence >= 0.7 {
                healed_content = healed_content.replace(&correction.original, &correction.corrected);
            }
            let pattern_key = format!("{:?}:{}", correction.kind, correction.original);
            *patterns.entry(pattern_key).or_default() += 1;
            corrections.push(correction);
        }

        // Check import/use statements
        let import_corrections = check_imports(block, graph);
        for correction in import_corrections {
            if correction.confidence >= 0.8 {
                healed_content = healed_content.replace(&correction.original, &correction.corrected);
            }
            corrections.push(correction);
        }

        // Check file path references
        let file_corrections = check_file_references(block, graph);
        corrections.extend(file_corrections);
    }

    let pattern_vec: Vec<HallucinationPattern> = patterns.into_iter()
        .map(|(p, f)| HallucinationPattern { pattern: p, frequency: f })
        .collect();

    HealResult {
        healed: !corrections.is_empty(),
        content: healed_content,
        corrections,
        patterns: pattern_vec,
    }
}

fn extract_code_sections(content: &str) -> Vec<String> {
    let mut blocks = Vec::new();
    let mut in_block = false;
    let mut current = String::new();

    for line in content.lines() {
        if line.starts_with("```") {
            if in_block {
                blocks.push(current.clone());
                current.clear();
                in_block = false;
            } else {
                in_block = true;
            }
        } else if in_block {
            current.push_str(line);
            current.push('\n');
        }
    }

    // Also consider non-code-block inline code references
    blocks.push(content.to_string());
    blocks
}

fn check_function_references(code: &str, graph: &Graph) -> Vec<Correction> {
    let mut corrections = Vec::new();

    // Extract function-call-like patterns: identifier followed by (
    let Ok(call_pattern) = regex::Regex::new(r"([a-zA-Z_][a-zA-Z0-9_]*)\s*\(") else {
        return corrections;
    };

    for caps in call_pattern.captures_iter(code) {
        let name = caps.get(1).map(|m| m.as_str()).unwrap_or("");
        if name.is_empty() || is_keyword(name) || name.len() < 3 { continue; }

        let resolved = graph.resolve(name, None);
        if resolved.is_empty() {
            // Symbol not found — try fuzzy match
            if let Some(suggestion) = fuzzy_find_symbol(name, graph) {
                corrections.push(Correction {
                    kind: CorrectionKind::NonExistentSymbol,
                    original: name.to_string(),
                    corrected: suggestion.clone(),
                    confidence: similarity(name, &suggestion),
                });
            }
        } else {
            // Symbol found — check if the usage looks correct (signature check)
            for &hash in &resolved {
                if let Some(sym) = graph.get(hash) {
                    if matches!(sym.kind, Kind::Function | Kind::Method) {
                        let sig = sym.signature();
                        if !sig.is_empty() {
                            // Check parameter count mismatch (rough heuristic)
                            let sig_params = count_params(&sig);
                            let call_args = count_call_args(code, name);
                            if call_args > 0 && sig_params > 0 && (call_args as i32 - sig_params as i32).unsigned_abs() > 1 {
                                corrections.push(Correction {
                                    kind: CorrectionKind::WrongSignature,
                                    original: format!("{}(...) called with {} args", name, call_args),
                                    corrected: format!("{} expects {} params: {}", name, sig_params, truncate_sig(&sig, 80)),
                                    confidence: 0.6,
                                });
                            }
                        }
                    }
                }
            }
        }
    }

    corrections
}

fn check_imports(code: &str, graph: &Graph) -> Vec<Correction> {
    let mut corrections = Vec::new();

    // Rust: use crate::module::symbol
    // Python: from module import symbol / import module
    // JS/TS: import { symbol } from 'module'
    for line in code.lines() {
        let trimmed = line.trim();

        // Check `use` statements (Rust)
        if let Some(path) = trimmed.strip_prefix("use ") {
            let path = path.trim_end_matches(';').trim();
            let last_segment = path.rsplit("::").next().unwrap_or(path);
            if last_segment != "*" && !last_segment.is_empty() {
                let resolved = graph.resolve(last_segment, None);
                if resolved.is_empty() {
                    if let Some(suggestion) = fuzzy_find_symbol(last_segment, graph) {
                        corrections.push(Correction {
                            kind: CorrectionKind::WrongImportPath,
                            original: last_segment.to_string(),
                            corrected: suggestion,
                            confidence: 0.6,
                        });
                    }
                }
            }
        }

        // Check `import` statements (JS/TS/Python)
        if trimmed.starts_with("import ") || trimmed.starts_with("from ") {
            let parts: Vec<&str> = trimmed.split_whitespace().collect();
            for part in &parts {
                let clean = part.trim_matches(|c: char| !c.is_alphanumeric() && c != '_');
                if clean.len() >= 3 && !is_keyword(clean) {
                    let resolved = graph.resolve(clean, None);
                    if resolved.is_empty() {
                        if let Some(suggestion) = fuzzy_find_symbol(clean, graph) {
                            corrections.push(Correction {
                                kind: CorrectionKind::WrongImportPath,
                                original: clean.to_string(),
                                corrected: suggestion,
                                confidence: 0.5,
                            });
                        }
                    }
                }
            }
        }
    }

    corrections
}

fn check_file_references(code: &str, graph: &Graph) -> Vec<Correction> {
    let mut corrections = Vec::new();

    for word in code.split_whitespace() {
        let trimmed = word.trim_matches(|c: char| !c.is_alphanumeric() && c != '/' && c != '.' && c != '_');
        if !trimmed.contains('/') && !trimmed.contains('.') { continue; }
        if trimmed.len() < 5 { continue; }

        let has_ext = trimmed.contains(".rs") || trimmed.contains(".ts") || trimmed.contains(".py")
            || trimmed.contains(".js") || trimmed.contains(".go") || trimmed.contains(".java");
        if !has_ext { continue; }

        // Check if this file exists in the graph
        let file_id = graph.file_id(trimmed);
        if file_id.is_none() {
            // Try basename
            let basename = std::path::Path::new(trimmed)
                .file_name()
                .and_then(|n| n.to_str())
                .unwrap_or("");
            if !basename.is_empty() {
                let by_basename = graph.file_id_by_basename(basename);
                if let Some(file_id) = by_basename {
                    if let Some(correct_path) = graph.file_path(file_id) {
                        corrections.push(Correction {
                            kind: CorrectionKind::NonExistentFile,
                            original: trimmed.to_string(),
                            corrected: correct_path,
                            confidence: 0.8,
                        });
                    }
                }
            }
        }
    }

    corrections
}

fn fuzzy_find_symbol(name: &str, graph: &Graph) -> Option<String> {
    let lower = name.to_lowercase();
    let mut best: Option<(String, f32)> = None;

    for sym in graph.all_symbols().iter().take(5000) {
        let sym_lower = sym.name.to_lowercase();
        let sim = similarity(&lower, &sym_lower);
        if sim > 0.7 {
            if best.as_ref().map_or(true, |(_, s)| sim > *s) {
                best = Some((sym.name.clone(), sim));
            }
        }
    }

    best.map(|(name, _)| name)
}

fn similarity(a: &str, b: &str) -> f32 {
    if a == b { return 1.0; }
    if a.is_empty() || b.is_empty() { return 0.0; }

    let len_a = a.len();
    let len_b = b.len();
    let max_len = len_a.max(len_b);

    // Simple character overlap ratio
    let a_chars: std::collections::HashSet<char> = a.chars().collect();
    let b_chars: std::collections::HashSet<char> = b.chars().collect();
    let common = a_chars.intersection(&b_chars).count();

    let char_sim = common as f32 / max_len as f32;

    // Prefix match bonus
    let prefix_len = a.chars().zip(b.chars()).take_while(|(a, b)| a == b).count();
    let prefix_sim = prefix_len as f32 / max_len as f32;

    (char_sim * 0.5 + prefix_sim * 0.5).min(1.0)
}

fn count_params(sig: &str) -> usize {
    let inner = sig.split('(').nth(1).unwrap_or("").split(')').next().unwrap_or("");
    if inner.trim().is_empty() { return 0; }
    // Don't count &self/self as a param
    inner.split(',')
        .map(|p| p.trim())
        .filter(|p| !p.is_empty() && *p != "self" && *p != "&self" && *p != "&mut self")
        .count()
}

fn count_call_args(code: &str, fn_name: &str) -> usize {
    let pattern = format!("{}(", fn_name);
    if let Some(start) = code.find(&pattern) {
        let rest = &code[start + pattern.len()..];
        let inner = rest.split(')').next().unwrap_or("");
        if inner.trim().is_empty() { return 0; }
        inner.split(',').count()
    } else {
        0
    }
}

fn truncate_sig(sig: &str, max: usize) -> String {
    if sig.len() <= max { sig.to_string() }
    else { format!("{}...", &sig[..max]) }
}

fn is_keyword(name: &str) -> bool {
    matches!(name,
        "fn" | "def" | "function" | "class" | "struct" | "enum" | "trait" | "impl"
        | "pub" | "async" | "await" | "return" | "if" | "else" | "for" | "while"
        | "let" | "var" | "const" | "mut" | "self" | "this" | "new" | "true" | "false"
        | "import" | "from" | "export" | "use" | "mod" | "crate" | "super"
        | "try" | "catch" | "throw" | "raise" | "except" | "finally"
        | "match" | "case" | "switch" | "break" | "continue"
        | "Some" | "None" | "Ok" | "Err" | "Result" | "Option" | "Vec" | "String"
        | "println" | "print" | "format" | "assert" | "debug" | "info" | "warn" | "error"
    )
}

/// Store hallucination patterns for future prevention.
pub fn store_hallucination_patterns(
    patterns: &[HallucinationPattern],
    mem: &mut crate::memory::RepoMemory,
) {
    for p in patterns {
        if p.frequency >= 2 {
            mem.observe(
                &format!("hallucination.{}", p.pattern.split(':').next().unwrap_or("unknown")),
                &p.pattern,
            );
        }
    }
}

/// Generate a prevention prompt from known hallucination patterns.
pub fn hallucination_prevention_lines(observations: &[crate::memory::Observation]) -> Vec<String> {
    let mut lines = Vec::new();

    let hallucination_obs: Vec<_> = observations.iter()
        .filter(|o| o.key.starts_with("hallucination.") && o.confidence >= 0.6)
        .collect();

    if !hallucination_obs.is_empty() {
        lines.push("Known hallucination patterns in this codebase:".to_string());
        for obs in hallucination_obs.iter().take(5) {
            lines.push(format!("  - {}", obs.value));
        }
    }

    lines
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn heal_no_code() {
        let graph = Graph::new(64);
        let result = heal_response("No code here, just text.", &graph);
        assert!(!result.healed);
        assert!(result.corrections.is_empty());
    }

    #[test]
    fn similarity_exact() {
        assert_eq!(similarity("hello", "hello"), 1.0);
    }

    #[test]
    fn similarity_partial() {
        let sim = similarity("getUserById", "get_user_by_id");
        assert!(sim > 0.3);
    }

    #[test]
    fn count_params_basic() {
        assert_eq!(count_params("fn foo(a: i32, b: String) -> bool"), 2);
        assert_eq!(count_params("fn bar()"), 0);
        assert_eq!(count_params("fn baz(&self, x: i32)"), 1);
    }

    #[test]
    fn is_keyword_check() {
        assert!(is_keyword("fn"));
        assert!(is_keyword("import"));
        assert!(!is_keyword("getUserById"));
    }
}
