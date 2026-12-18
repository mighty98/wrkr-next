//! Clone / Duplication Detection — finds near-duplicate functions
//! using structural fingerprinting (normalized token sequences).

use wrkr_core::graph::Graph;
use wrkr_core::issue::{AnalysisLevel, Category, Issue, Severity};
use wrkr_core::symbol::Kind;
use std::collections::HashMap;

#[derive(Debug, Clone)]
pub struct DuplicationIssue {
    pub file_a: String,
    pub line_a: u32,
    pub name_a: String,
    pub file_b: String,
    pub line_b: u32,
    pub name_b: String,
    pub similarity: f64,
}

/// Structural fingerprint: normalized token sequence hash for clone detection.
#[derive(Debug, Clone)]
struct FunctionFingerprint {
    name: String,
    file_path: String,
    line: u32,
    token_hash: u64,
    normalized_tokens: Vec<u8>,
    line_count: u32,
}

/// Analyze the graph for near-duplicate functions.
pub fn analyze_duplication(graph: &Graph) -> Vec<DuplicationIssue> {
    analyze_duplication_with_threshold(graph, 0.85, 5)
}

pub fn analyze_duplication_with_threshold(
    graph: &Graph,
    similarity_threshold: f64,
    min_lines: u32,
) -> Vec<DuplicationIssue> {
    let mut issues = Vec::new();
    let mut fingerprints: Vec<FunctionFingerprint> = Vec::new();

    for sym in graph.all_symbols() {
        if !matches!(sym.kind, Kind::Function | Kind::Method) { continue; }
        let source = sym.source();
        if source.is_empty() { continue; }
        let line_count = source.lines().count() as u32;
        if line_count < min_lines { continue; }

        let file_path = graph.file_path(sym.file_id).unwrap_or_default();
        if is_test_file(&file_path) { continue; }

        let normalized = normalize_tokens(&source);
        let token_hash = hash_bytes(&normalized);

        fingerprints.push(FunctionFingerprint {
            name: sym.name.clone(),
            file_path,
            line: sym.start,
            token_hash,
            normalized_tokens: normalized,
            line_count,
        });
    }

    // Group by exact hash first (O(n) for exact clones)
    let mut hash_groups: HashMap<u64, Vec<usize>> = HashMap::new();
    for (i, fp) in fingerprints.iter().enumerate() {
        hash_groups.entry(fp.token_hash).or_default().push(i);
    }

    // Report exact clones
    let mut reported: std::collections::HashSet<(usize, usize)> = std::collections::HashSet::new();
    for indices in hash_groups.values() {
        if indices.len() < 2 { continue; }
        for i in 0..indices.len() {
            for j in (i + 1)..indices.len() {
                let a = &fingerprints[indices[i]];
                let b = &fingerprints[indices[j]];
                if a.name == b.name && a.file_path == b.file_path { continue; }
                let key = (indices[i].min(indices[j]), indices[i].max(indices[j]));
                if reported.insert(key) {
                    issues.push(DuplicationIssue {
                        file_a: a.file_path.clone(),
                        line_a: a.line,
                        name_a: a.name.clone(),
                        file_b: b.file_path.clone(),
                        line_b: b.line,
                        name_b: b.name.clone(),
                        similarity: 1.0,
                    });
                }
            }
        }
    }

    // Near-clone detection via token similarity (only for larger functions, O(n²) bounded)
    let large: Vec<usize> = fingerprints.iter().enumerate()
        .filter(|(_, fp)| fp.line_count >= 10)
        .map(|(i, _)| i)
        .collect();

    // Limit to avoid quadratic blowup on very large codebases
    let limit = large.len().min(500);
    for i in 0..limit {
        for j in (i + 1)..limit {
            let ai = large[i];
            let bi = large[j];
            let key = (ai.min(bi), ai.max(bi));
            if reported.contains(&key) { continue; }

            let a = &fingerprints[ai];
            let b = &fingerprints[bi];
            if a.name == b.name && a.file_path == b.file_path { continue; }

            let sim = token_similarity(&a.normalized_tokens, &b.normalized_tokens);
            if sim >= similarity_threshold {
                reported.insert(key);
                issues.push(DuplicationIssue {
                    file_a: a.file_path.clone(),
                    line_a: a.line,
                    name_a: a.name.clone(),
                    file_b: b.file_path.clone(),
                    line_b: b.line,
                    name_b: b.name.clone(),
                    similarity: sim,
                });
            }
        }
    }

    issues.sort_by(|a, b| b.similarity.partial_cmp(&a.similarity).unwrap_or(std::cmp::Ordering::Equal));
    issues
}

/// Normalize source to a token sequence: strip names, literals, whitespace, comments.
/// Replaces identifiers with `V`, string literals with `S`, numbers with `N`.
fn normalize_tokens(source: &str) -> Vec<u8> {
    let mut tokens = Vec::new();
    let mut in_string = false;
    let mut string_char = '"';
    let mut in_comment = false;
    let mut in_ident = false;

    let bytes = source.as_bytes();
    let len = bytes.len();
    let mut i = 0;

    while i < len {
        let b = bytes[i];

        // Handle comments
        if !in_string {
            if i + 1 < len && b == b'/' && bytes[i + 1] == b'/' {
                // Line comment — skip to end of line
                while i < len && bytes[i] != b'\n' { i += 1; }
                continue;
            }
            if i + 1 < len && b == b'/' && bytes[i + 1] == b'*' {
                in_comment = true;
                i += 2;
                continue;
            }
        }
        if in_comment {
            if i + 1 < len && b == b'*' && bytes[i + 1] == b'/' {
                in_comment = false;
                i += 2;
            } else {
                i += 1;
            }
            continue;
        }

        // Handle strings
        if in_string {
            if b == string_char as u8 && (i == 0 || bytes[i - 1] != b'\\') {
                in_string = false;
                tokens.push(b'S');
            }
            i += 1;
            continue;
        }
        if b == b'"' || b == b'\'' || b == b'`' {
            in_string = true;
            string_char = b as char;
            i += 1;
            continue;
        }

        // Identifiers → V
        if b.is_ascii_alphabetic() || b == b'_' {
            if !in_ident {
                in_ident = true;
                tokens.push(b'V');
            }
            i += 1;
            continue;
        }
        in_ident = false;

        // Numbers → N
        if b.is_ascii_digit() {
            if tokens.last() != Some(&b'N') {
                tokens.push(b'N');
            }
            i += 1;
            continue;
        }

        // Structural tokens preserved
        if !b.is_ascii_whitespace() {
            tokens.push(b);
        }

        i += 1;
    }

    tokens
}

fn hash_bytes(bytes: &[u8]) -> u64 {
    use std::hash::{Hash, Hasher};
    let mut hasher = std::collections::hash_map::DefaultHasher::new();
    bytes.hash(&mut hasher);
    hasher.finish()
}

/// Compute similarity between two token sequences using bigram overlap (Dice coefficient).
fn token_similarity(a: &[u8], b: &[u8]) -> f64 {
    if a.len() < 2 || b.len() < 2 { return 0.0; }

    let bigrams_a: std::collections::HashSet<(u8, u8)> = a.windows(2).map(|w| (w[0], w[1])).collect();
    let bigrams_b: std::collections::HashSet<(u8, u8)> = b.windows(2).map(|w| (w[0], w[1])).collect();

    let intersection = bigrams_a.intersection(&bigrams_b).count();
    let total = bigrams_a.len() + bigrams_b.len();

    if total == 0 { return 0.0; }
    (2.0 * intersection as f64) / total as f64
}

fn is_test_file(path: &str) -> bool {
    let lower = path.to_lowercase();
    lower.contains("test") || lower.contains("spec") || lower.contains("__tests__")
}

pub fn duplication_issue_to_issue(di: &DuplicationIssue) -> Issue {
    let severity = if di.similarity >= 0.95 { Severity::Warning } else { Severity::Info };
    let pct = (di.similarity * 100.0) as u32;

    Issue {
        file: di.file_a.clone(),
        line: di.line_a,
        col: 0,
        end_line: di.line_a,
        end_col: 0,
        severity,
        code: leak_code("DIM-DUP-001"),
        message: format!(
            "Near-duplicate code ({}% similar): `{}` and `{}` in `{}`",
            pct, di.name_a, di.name_b, di.file_b,
        ),
        category: Category::Duplication,
        level: AnalysisLevel::CrossFunction,
        fix: None,
    }
}

fn leak_code(code: &str) -> &'static str {
    use parking_lot::Mutex;
    use std::collections::HashSet;
    static CODES: std::sync::LazyLock<Mutex<HashSet<&'static str>>> =
        std::sync::LazyLock::new(|| Mutex::new(HashSet::new()));
    let mut set = CODES.lock();
    if let Some(&existing) = set.get(code) { return existing; }
    let leaked: &'static str = Box::leak(code.to_string().into_boxed_str());
    set.insert(leaked);
    leaked
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn normalize_strips_names() {
        let a = normalize_tokens("fn foo(x: i32) { return x + 1; }");
        let b = normalize_tokens("fn bar(y: i32) { return y + 1; }");
        assert_eq!(a, b, "renaming variables shouldn't change the fingerprint");
    }

    #[test]
    fn exact_clone_detection() {
        let a = normalize_tokens("function calculate(a, b) { return a * b + a; }");
        let b = normalize_tokens("function compute(x, y) { return x * y + x; }");
        let sim = token_similarity(&a, &b);
        assert!(sim > 0.9, "structurally identical should be >90% similar, got {:.2}", sim);
    }

    #[test]
    fn different_functions_low_similarity() {
        let a = normalize_tokens("fn add(a: i32, b: i32) -> i32 { a + b }");
        let b = normalize_tokens("fn process_request(req: Request) -> Response { validate(req); transform(req); send(req) }");
        let sim = token_similarity(&a, &b);
        assert!(sim < 0.7, "different structures should be <70% similar, got {:.2}", sim);
    }
}
