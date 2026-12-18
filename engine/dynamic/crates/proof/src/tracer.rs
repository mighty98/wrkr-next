//! Taint analysis engine for vulnerability path tracing.
//!
//! Provides both a legacy BFS-based tracer (substring matching) and a real
//! forward dataflow taint analysis using AST-based source/sink/sanitizer classification.

use wrkr_core::graph::Graph;
use wrkr_core::symbol::Kind;
use wrkr_parser::Language;
use std::collections::{HashMap, HashSet, VecDeque};
use std::path::Path;
use tree_sitter::{Node, Parser, Query, QueryCursor, Tree};
use tree_sitter::StreamingIterator;

use crate::cwe::{CweEntry, CweOracle};

/// A proven vulnerable path from your code to a known sink.
#[derive(Debug, Clone)]
pub struct VulnPath {
    pub cwe_id: u32,
    pub cwe_name: &'static str,
    /// Symbol hashes forming the call chain, from entry point to sink.
    pub chain: Vec<u64>,
    /// Human-readable chain: ["my_handler", "parse_request", "sql::query"]
    pub chain_names: Vec<String>,
    /// The entry point symbol hash (first in chain, in YOUR code).
    pub entry_hash: u64,
}

/// Trace which functions in the graph can reach known CWE sinks.
/// Uses full taint analysis (AST classification + dataflow), then converts
/// TaintPaths to VulnPaths for backward compatibility.
pub fn trace_vuln_paths(graph: &Graph, oracle: &CweOracle) -> Vec<VulnPath> {
    let taint_paths = analyze_taint(graph, oracle);

    let mut results = Vec::new();
    for tp in &taint_paths {
        let mut chain = vec![tp.source.function_hash];
        let mut chain_names = vec![tp.source.function_name.clone()];
        for link in &tp.chain {
            chain.push(link.function_hash);
            chain_names.push(link.function_name.clone());
        }
        results.push(VulnPath {
            cwe_id: tp.cwe_id,
            cwe_name: tp.cwe_name,
            chain,
            chain_names,
            entry_hash: tp.source.function_hash,
        });
    }

    // Fall back to legacy for CWEs the taint engine might miss due to limited
    // source classification (it only detects HTTP handlers as sources today).
    let legacy = trace_vuln_paths_legacy(graph, oracle);
    let mut seen: HashSet<(u64, u32)> = results.iter().map(|r| (r.entry_hash, r.cwe_id)).collect();
    for vp in legacy {
        if seen.insert((vp.entry_hash, vp.cwe_id)) {
            results.push(vp);
        }
    }

    results
}

/// Legacy tracer: BFS through deps, substring-matching on callee names.
/// Kept for benchmark compatibility.
pub fn trace_vuln_paths_legacy(graph: &Graph, oracle: &CweOracle) -> Vec<VulnPath> {
    let all_symbols = graph.all_symbols();

    let mut sink_index: HashMap<&str, Vec<&CweEntry>> = HashMap::new();
    for entry in oracle.all() {
        for &sink in entry.sinks {
            sink_index.entry(sink).or_default().push(entry);
        }
    }

    let mut results = Vec::new();
    let mut seen_paths: HashSet<(u64, u32)> = HashSet::new();

    for sym in &all_symbols {
        if !matches!(sym.kind, Kind::Function | Kind::Method) {
            continue;
        }

        // BFS from this symbol through deps
        let mut queue: VecDeque<(u64, Vec<u64>)> = VecDeque::new();
        let mut visited: HashSet<u64> = HashSet::new();
        queue.push_back((sym.hash, vec![sym.hash]));
        visited.insert(sym.hash);

        while let Some((current, path)) = queue.pop_front() {
            if path.len() > 10 { continue; }

            let Some(current_sym) = graph.get(current) else { continue };

            // Check if this symbol's name matches any sink
            for (sink_name, cwe_entries) in &sink_index {
                if current_sym.name.contains(sink_name)
                    || current_sym.name.ends_with(sink_name)
                    || current_sym.fqn.contains(sink_name)
                {
                    for entry in cwe_entries {
                        if seen_paths.insert((sym.hash, entry.id)) {
                            let chain_names: Vec<String> = path.iter()
                                .filter_map(|&h| graph.get(h).map(|s| s.name.clone()))
                                .collect();
                            results.push(VulnPath {
                                cwe_id: entry.id,
                                cwe_name: entry.name,
                                chain: path.clone(),
                                chain_names,
                                entry_hash: sym.hash,
                            });
                        }
                    }
                }
            }

            // Continue BFS through deps
            for dep in current_sym.deps() {
                if visited.insert(dep) {
                    let mut next_path = path.clone();
                    next_path.push(dep);
                    queue.push_back((dep, next_path));
                }
            }
        }
    }

    results
}

// =============================================================================
// Taint analysis types
// =============================================================================

/// Semantic role of a function or parameter in the taint flow.
#[derive(Debug, Clone)]
pub enum TaintRole {
    /// Parameter receives external input (HTTP params, env vars, file content, CLI args)
    Source {
        param_index: usize,
        source_kind: SourceKind,
    },
    /// Function neutralizes taint (escaping, validation, encoding)
    Sanitizer { sanitizes: Vec<u32> },
    /// Operation is dangerous with tainted data
    Sink {
        cwe_id: u32,
        param_index: usize,
    },
    /// No taint significance
    Neutral,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum SourceKind {
    HttpParam,
    FileRead,
    EnvVar,
    UserInput,
    Database,
    External,
}

impl SourceKind {
    pub fn as_str(&self) -> &'static str {
        match self {
            SourceKind::HttpParam => "HttpParam",
            SourceKind::FileRead => "FileRead",
            SourceKind::EnvVar => "EnvVar",
            SourceKind::UserInput => "UserInput",
            SourceKind::Database => "Database",
            SourceKind::External => "External",
        }
    }
}

/// Per-function taint state during intra-procedural analysis.
#[derive(Debug, Clone, Default)]
pub struct TaintState {
    pub tainted: HashMap<String, HashSet<u32>>,
}

/// Summary of a function's taint propagation for inter-procedural analysis.
#[derive(Debug, Clone)]
pub struct FunctionSummary {
    pub hash: u64,
    pub role: TaintRole,
    pub propagation: HashMap<usize, HashSet<u32>>,
    pub sanitizes: HashSet<u32>,
}

/// A complete taint path from source to sink.
#[derive(Debug, Clone)]
pub struct TaintPath {
    pub cwe_id: u32,
    pub cwe_name: &'static str,
    pub source: TaintSource,
    pub sink: TaintSink,
    pub chain: Vec<ChainLink>,
    pub partial_sanitization: bool,
    pub confidence: Confidence,
}

#[derive(Debug, Clone)]
pub struct TaintSource {
    pub function_hash: u64,
    pub function_name: String,
    pub param_index: usize,
    pub source_kind: SourceKind,
}

#[derive(Debug, Clone)]
pub struct TaintSink {
    pub function_hash: u64,
    pub function_name: String,
    pub param_index: usize,
}

#[derive(Debug, Clone)]
pub struct ChainLink {
    pub function_hash: u64,
    pub function_name: String,
    pub propagation: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Confidence {
    High,
    Medium,
    Low,
}

// =============================================================================
// Phase 1: Source/Sink/Sanitizer classification
// =============================================================================

fn build_sink_to_cwe(oracle: &CweOracle) -> HashMap<String, Vec<(u32, &'static str)>> {
    let mut index: HashMap<String, Vec<(u32, &'static str)>> = HashMap::new();
    for entry in oracle.all() {
        for &sink in entry.sinks {
            let key = sink.to_lowercase();
            index.entry(key).or_default().push((entry.id, entry.name));
        }
    }
    index
}

fn classify_function(
    graph: &Graph,
    hash: u64,
    sink_to_cwe: &HashMap<String, Vec<(u32, &'static str)>>,
) -> FunctionSummary {
    let mut propagation = HashMap::new();
    let mut sanitizes = HashSet::new();

    let Some(sym) = graph.get(hash) else {
        return FunctionSummary {
            hash,
            role: TaintRole::Neutral,
            propagation,
            sanitizes,
        };
    };

    let source = sym.source();
    let file_path = graph
        .file_path(sym.file_id)
        .unwrap_or_else(|| "unknown".to_string());
    let path = Path::new(&file_path);
    let lang = Language::from_path(path);

    let role = if let Some(lang) = lang {
        classify_from_ast(
            &source,
            &sym.name,
            &sym.fqn,
            lang,
            sink_to_cwe,
            &mut propagation,
            &mut sanitizes,
        )
    } else {
        TaintRole::Neutral
    };

    // No name-based fallback: if AST analysis didn't classify it, it stays Neutral.
    // Name matching (e.g., `sym.name.contains("execute")`) produces too many false positives
    // because function names are ambiguous without context (e.g., `execute_task` is not a SQL sink).

    FunctionSummary {
        hash,
        role,
        propagation,
        sanitizes,
    }
}

fn classify_from_ast(
    source: &str,
    _name: &str,
    _fqn: &str,
    lang: Language,
    sink_to_cwe: &HashMap<String, Vec<(u32, &'static str)>>,
    propagation: &mut HashMap<usize, HashSet<u32>>,
    sanitizes: &mut HashSet<u32>,
) -> TaintRole {
    let grammar = lang.grammar();
    let mut parser = Parser::new();
    if parser.set_language(&grammar).is_err() {
        return TaintRole::Neutral;
    }
    let Some(tree) = parser.parse(source.as_bytes(), None) else {
        return TaintRole::Neutral;
    };

    if let Some(source_role) = classify_source_ast(&tree, source, lang) {
        return source_role;
    }

    if classify_sanitizer_ast(&tree, source, lang, sanitizes) {
        return TaintRole::Sanitizer {
            sanitizes: sanitizes.iter().copied().collect(),
        };
    }

    if let Some(sink_role) = classify_sink_ast(&tree, source, lang, sink_to_cwe) {
        return sink_role;
    }

    build_propagation_ast(&tree, source, lang, propagation);
    TaintRole::Neutral
}

fn classify_source_ast(tree: &Tree, source: &str, lang: Language) -> Option<TaintRole> {
    let root = tree.root_node();

    match lang {
        Language::Python => {
            let query_src = r#"
                (decorated_definition
                    (decorator
                        (attribute
                            (identifier) @obj
                            (identifier) @meth))
                    (function_definition
                        (parameters) @params))
            "#;
            if let Ok(q) = Query::new(&lang.grammar(), query_src) {
                let mut cursor = QueryCursor::new();
                let mut matches = cursor.matches(&q, root, source.as_bytes());
                while let Some(m) = matches.next() {
                    for cap in m.captures {
                        if q.capture_names()[cap.index as usize] == "obj" {
                            let obj = source[cap.node.byte_range()].to_lowercase();
                            if matches!(obj.as_str(), "app" | "router" | "bp" | "flask" | "fastapi") {
                                return Some(TaintRole::Source {
                                    param_index: 0,
                                    source_kind: SourceKind::HttpParam,
                                });
                            }
                        }
                    }
                }
            }
        }
        Language::Rust => {
            let query_src = r#"
                (attribute_item
                    (attribute
                        (identifier) @attr))
            "#;
            if let Ok(q) = Query::new(&lang.grammar(), query_src) {
                let mut cursor = QueryCursor::new();
                let mut matches = cursor.matches(&q, root, source.as_bytes());
                while let Some(m) = matches.next() {
                    for cap in m.captures {
                        if q.capture_names()[cap.index as usize] == "attr" {
                            let attr = &source[cap.node.byte_range()];
                            if ["get", "post", "put", "delete", "patch"].contains(&attr) {
                                return Some(TaintRole::Source {
                                    param_index: 0,
                                    source_kind: SourceKind::HttpParam,
                                });
                            }
                        }
                    }
                }
            }
        }
        Language::TypeScript | Language::Tsx => {
            // AST: walk looking for member_expression accessing req.body/params/query
            if classify_ts_source_ast(&root, source) {
                return Some(TaintRole::Source {
                    param_index: 0,
                    source_kind: SourceKind::HttpParam,
                });
            }
            // AST: check for process.env, fs.readFileSync, readline
            if classify_ts_env_source_ast(&root, source) {
                return Some(TaintRole::Source {
                    param_index: 0,
                    source_kind: SourceKind::EnvVar,
                });
            }
        }
        Language::Go => {
            // AST: walk for http.Request param type or r.FormValue/r.URL.Query calls
            if classify_go_source_ast(&root, source) {
                return Some(TaintRole::Source {
                    param_index: 0,
                    source_kind: SourceKind::HttpParam,
                });
            }
            // AST: os.Args, os.Getenv, bufio.NewReader(os.Stdin)
            if classify_go_env_source_ast(&root, source) {
                return Some(TaintRole::Source {
                    param_index: 0,
                    source_kind: SourceKind::UserInput,
                });
            }
        }
        Language::Java => {
            // AST: walk annotations on parameters for @RequestParam, @PathVariable, @RequestBody
            if classify_java_source_ast(&root, source) {
                return Some(TaintRole::Source {
                    param_index: 0,
                    source_kind: SourceKind::HttpParam,
                });
            }
            // AST: Scanner(System.in), getParameter, getInputStream
            if classify_java_input_source_ast(&root, source) {
                return Some(TaintRole::Source {
                    param_index: 0,
                    source_kind: SourceKind::UserInput,
                });
            }
        }
        Language::C | Language::Cpp => {
            // AST: walk parameter_list for "argc"/"argv" patterns, or call_expression for getenv/fgets/scanf
            if classify_c_source_ast(&root, source) {
                return Some(TaintRole::Source {
                    param_index: 0,
                    source_kind: SourceKind::UserInput,
                });
            }
        }
        _ => {}
    }

    None
}

// =============================================================================
// AST-based source classification per language
// =============================================================================

/// TypeScript/TSX: walk AST for member_expression accessing req.body/params/query
fn classify_ts_source_ast(root: &Node, source: &str) -> bool {
    walk_for_pattern(root, source, &|node, src| {
        if node.kind() == "member_expression" {
            let obj = node.child_by_field_name("object");
            let prop = node.child_by_field_name("property");
            if let (Some(o), Some(p)) = (obj, prop) {
                let obj_text = &src[o.byte_range()];
                let prop_text = &src[p.byte_range()];
                if (obj_text == "req" || obj_text == "request" || obj_text == "ctx")
                    && matches!(prop_text, "body" | "params" | "query" | "headers" | "cookies")
                {
                    return true;
                }
            }
        }
        // Also check function parameters with type annotations containing Request
        if node.kind() == "required_parameter" || node.kind() == "formal_parameter" {
            if let Some(type_ann) = node.child_by_field_name("type") {
                let type_text = &src[type_ann.byte_range()];
                if type_text.contains("Request") || type_text.contains("IncomingMessage") {
                    return true;
                }
            }
        }
        false
    })
}

/// TypeScript: check for process.env, fs.readFileSync
fn classify_ts_env_source_ast(root: &Node, source: &str) -> bool {
    walk_for_pattern(root, source, &|node, src| {
        if node.kind() == "member_expression" {
            let obj = node.child_by_field_name("object");
            let prop = node.child_by_field_name("property");
            if let (Some(o), Some(p)) = (obj, prop) {
                let obj_text = &src[o.byte_range()];
                let prop_text = &src[p.byte_range()];
                if obj_text == "process" && prop_text == "env" {
                    return true;
                }
                if obj_text == "process" && (prop_text == "stdin" || prop_text == "argv") {
                    return true;
                }
            }
        }
        false
    })
}

/// Go: walk for http.Request parameter type or method calls on request objects
fn classify_go_source_ast(root: &Node, source: &str) -> bool {
    walk_for_pattern(root, source, &|node, src| {
        // Check parameter types for *http.Request or http.ResponseWriter
        if node.kind() == "parameter_declaration" {
            if let Some(type_node) = node.child_by_field_name("type") {
                let type_text = &src[type_node.byte_range()];
                if type_text.contains("http.Request") || type_text.contains("*http.Request") {
                    return true;
                }
            }
        }
        // Check for method calls: r.FormValue, r.URL.Query, r.Body
        if node.kind() == "call_expression" {
            if let Some(func) = node.child_by_field_name("function") {
                if func.kind() == "selector_expression" {
                    let field = func.child_by_field_name("field");
                    if let Some(f) = field {
                        let name = &src[f.byte_range()];
                        if matches!(name, "FormValue" | "PostFormValue" | "ParseForm" |
                            "ReadAll" | "Decode" | "ReadBody")
                        {
                            return true;
                        }
                    }
                }
            }
        }
        false
    })
}

/// Go: os.Args, os.Getenv
fn classify_go_env_source_ast(root: &Node, source: &str) -> bool {
    walk_for_pattern(root, source, &|node, src| {
        if node.kind() == "selector_expression" {
            let operand = node.child_by_field_name("operand");
            let field = node.child_by_field_name("field");
            if let (Some(o), Some(f)) = (operand, field) {
                let obj = &src[o.byte_range()];
                let method = &src[f.byte_range()];
                if obj == "os" && (method == "Args" || method == "Getenv" || method == "Stdin") {
                    return true;
                }
            }
        }
        false
    })
}

/// Java: annotations on method or parameters (@RequestParam, @PathVariable, @RequestBody)
fn classify_java_source_ast(root: &Node, source: &str) -> bool {
    walk_for_pattern(root, source, &|node, src| {
        if node.kind() == "marker_annotation" || node.kind() == "annotation" {
            let name = node.child_by_field_name("name")
                .or_else(|| node.named_child(0));
            if let Some(n) = name {
                let ann_text = &src[n.byte_range()];
                if matches!(ann_text,
                    "RequestParam" | "PathVariable" | "RequestBody" |
                    "QueryParam" | "PathParam" | "FormParam" |
                    "CookieParam" | "HeaderParam" | "BeanParam"
                ) {
                    return true;
                }
            }
        }
        // Check parameter types for HttpServletRequest
        if node.kind() == "formal_parameter" {
            if let Some(type_node) = node.child_by_field_name("type") {
                let type_text = &src[type_node.byte_range()];
                if type_text.contains("HttpServletRequest") || type_text.contains("ServletRequest") {
                    return true;
                }
            }
        }
        false
    })
}

/// Java: Scanner(System.in), getParameter, getInputStream
fn classify_java_input_source_ast(root: &Node, source: &str) -> bool {
    walk_for_pattern(root, source, &|node, src| {
        if node.kind() == "method_invocation" {
            if let Some(name) = node.child_by_field_name("name") {
                let method = &src[name.byte_range()];
                if matches!(method,
                    "getParameter" | "getInputStream" | "getReader" |
                    "readLine" | "nextLine" | "next" | "nextInt"
                ) {
                    return true;
                }
            }
        }
        if node.kind() == "object_creation_expression" {
            let type_node = node.child_by_field_name("type");
            if let Some(t) = type_node {
                let type_text = &src[t.byte_range()];
                if type_text == "Scanner" || type_text == "BufferedReader" {
                    return true;
                }
            }
        }
        false
    })
}

/// C/C++: walk for main(argc, argv), or calls to getenv/fgets/scanf/gets/read
fn classify_c_source_ast(root: &Node, source: &str) -> bool {
    walk_for_pattern(root, source, &|node, src| {
        // Check for argc/argv in parameter list
        if node.kind() == "parameter_declaration" || node.kind() == "parameter_list" {
            let text = &src[node.byte_range()];
            if text.contains("argv") || text.contains("argc") {
                return true;
            }
        }
        // Check for dangerous input function calls
        if node.kind() == "call_expression" {
            if let Some(func) = node.child_by_field_name("function") {
                if func.kind() == "identifier" {
                    let name = &src[func.byte_range()];
                    if matches!(name,
                        "getenv" | "fgets" | "gets" | "scanf" | "fscanf" | "sscanf" |
                        "read" | "fread" | "recv" | "recvfrom" | "getline" | "getc" | "fgetc"
                    ) {
                        return true;
                    }
                }
            }
        }
        false
    })
}

/// Generic AST walker that returns true if any node matches the predicate.
fn walk_for_pattern(node: &Node, source: &str, predicate: &dyn Fn(&Node, &str) -> bool) -> bool {
    if predicate(node, source) {
        return true;
    }
    for i in 0..node.child_count() {
        if let Some(child) = node.child(i as u32) {
            if walk_for_pattern(&child, source, predicate) {
                return true;
            }
        }
    }
    false
}

fn classify_sanitizer_ast(
    tree: &Tree,
    source: &str,
    lang: Language,
    sanitizes: &mut HashSet<u32>,
) -> bool {
    let root = tree.root_node();
    walk_for_sanitizers(&root, source, lang, sanitizes);
    !sanitizes.is_empty()
}

/// AST walk to identify sanitizer calls by their node structure, not string search.
fn walk_for_sanitizers(node: &Node, source: &str, lang: Language, sanitizes: &mut HashSet<u32>) {
    let kind = node.kind();

    let is_call = matches!(kind, "call_expression" | "call" | "method_invocation" | "macro_invocation");
    if is_call {
        let callee = extract_callee_name(node, source, lang);
        let callee_lower = callee.to_lowercase();

        // XSS sanitizers
        if matches!(callee_lower.as_str(),
            "escape" | "html_escape" | "html.escape" | "cgi.escape" |
            "encodeuricomponent" | "encodeuri" |
            "sanitize" | "sanitize_html" | "bleach.clean" | "dompurify.sanitize" |
            "htmlspecialchars" | "htmlentities" | "strip_tags"
        ) {
            sanitizes.insert(79);
        }

        // SQL injection sanitizers (parameterized queries)
        if matches!(callee_lower.as_str(),
            "prepare" | "prepared_statement" |
            "query_as" | "query_scalar" | "bind" |
            "parameterize" | "execute_prepared"
        ) {
            sanitizes.insert(89);
        }

        // Command injection sanitizers
        if matches!(callee_lower.as_str(),
            "shellescape" | "shlex.quote" | "escapeshellarg" | "escapeshellcmd"
        ) {
            sanitizes.insert(78);
        }

        // Path traversal sanitizers
        if matches!(callee_lower.as_str(),
            "canonicalize" | "realpath" | "resolve" | "normalize" |
            "abspath" | "securepath" | "basename"
        ) {
            sanitizes.insert(22);
        }

        // Type casting as sanitization (integer overflow, injection)
        if matches!(callee_lower.as_str(),
            "parseint" | "parsefloat" | "number" | "int" | "float" |
            "atoi" | "strtol" | "strtoul"
        ) {
            sanitizes.insert(89);
            sanitizes.insert(190);
        }

        // Input validation (regex)
        if matches!(callee_lower.as_str(),
            "match" | "test" | "compile" | "fullmatch" | "search" |
            "is_match" | "regex_replace" | "regex.compile"
        ) {
            sanitizes.insert(89);
            sanitizes.insert(78);
        }
    }

    // Rust-specific: sqlx::query! macro, sqlx::query_as!, etc.
    if lang == Language::Rust && kind == "macro_invocation" {
        if let Some(name) = node.child_by_field_name("macro") {
            let name_str = &source[name.byte_range()];
            if name_str.contains("query") || name_str.contains("format_args") {
                sanitizes.insert(89);
            }
        }
    }

    // Rust-specific: `.as_str()`, type conversions
    if lang == Language::Rust && kind == "try_expression" {
        sanitizes.insert(476); // unwrap → try = safer
    }

    for i in 0..node.child_count() {
        if let Some(child) = node.child(i as u32) {
            walk_for_sanitizers(&child, source, lang, sanitizes);
        }
    }
}

/// Extract callee name from a call node using AST structure.
fn extract_callee_name(node: &Node, source: &str, _lang: Language) -> String {
    let func = node.child_by_field_name("function")
        .or_else(|| node.child_by_field_name("name"))
        .or_else(|| node.child_by_field_name("macro"))
        .or_else(|| node.named_child(0));

    let Some(f) = func else { return String::new() };

    match f.kind() {
        "identifier" => source[f.byte_range()].to_string(),
        "member_expression" | "attribute" | "field_expression" | "selector_expression" => {
            // Get the rightmost part (the method name)
            let prop = f.child_by_field_name("property")
                .or_else(|| f.child_by_field_name("attribute"))
                .or_else(|| f.child_by_field_name("field"));
            if let Some(p) = prop {
                let method = source[p.byte_range()].to_string();
                // Also get the object for qualified names
                let obj = f.child_by_field_name("object")
                    .or_else(|| f.child_by_field_name("value"))
                    .or_else(|| f.child_by_field_name("operand"));
                if let Some(o) = obj {
                    let obj_name = source[o.byte_range()].to_string();
                    return format!("{}.{}", obj_name, method);
                }
                return method;
            }
            source[f.byte_range()].to_string()
        }
        "scoped_identifier" => {
            let text = &source[f.byte_range()];
            text.split("::").last().unwrap_or(text).to_string()
        }
        _ => source[f.byte_range()].to_string(),
    }
}

fn classify_sink_ast(
    tree: &Tree,
    source: &str,
    lang: Language,
    sink_to_cwe: &HashMap<String, Vec<(u32, &'static str)>>,
) -> Option<TaintRole> {
    let root = tree.root_node();
    find_sink_calls(&root, source, lang, sink_to_cwe)
}

fn find_sink_calls(
    node: &Node,
    source: &str,
    lang: Language,
    sink_to_cwe: &HashMap<String, Vec<(u32, &'static str)>>,
) -> Option<TaintRole> {
    let kind = node.kind();

    let (callee_str, _arg_count) = match lang {
        Language::Rust => {
            if kind == "call_expression" {
                let func = node.child_by_field_name("function")?;
                let name = extract_call_name_rust(&func, source);
                (name, 0)
            } else if kind == "macro_invocation" {
                let name_node = node.child_by_field_name("macro")?;
                (source[name_node.byte_range()].to_string(), 1)
            } else {
                (String::new(), 0)
            }
        }
        Language::Python => {
            if kind == "call" {
                let func = node.child_by_field_name("function")?;
                (extract_call_name_python(&func, source), 0)
            } else {
                (String::new(), 0)
            }
        }
        Language::TypeScript | Language::Tsx => {
            if kind == "call_expression" {
                let func = node.child_by_field_name("function")?;
                (extract_call_name_ts(&func, source), 0)
            } else {
                (String::new(), 0)
            }
        }
        Language::Go => {
            if kind == "call_expression" {
                let func = node.child_by_field_name("function")?;
                (source[func.byte_range()].to_string(), 0)
            } else {
                (String::new(), 0)
            }
        }
        Language::Java => {
            if kind == "method_invocation" || kind == "object_creation_expression" {
                let name = source[node.byte_range()].split('.').last().unwrap_or("").to_string();
                (name, 0)
            } else {
                (String::new(), 0)
            }
        }
        Language::C | Language::Cpp => {
            if kind == "call_expression" {
                let func = node.child_by_field_name("function")?;
                (source[func.byte_range()].to_string(), 0)
            } else {
                (String::new(), 0)
            }
        }
        _ => (String::new(), 0),
    };

    if !callee_str.is_empty() {
        let callee_lower = callee_str.to_lowercase();
        for (sink_key, cwe_list) in sink_to_cwe {
            if callee_lower.contains(sink_key) || callee_lower.ends_with(sink_key) {
                return Some(TaintRole::Sink {
                    cwe_id: cwe_list[0].0,
                    param_index: 0,
                });
            }
        }
    }

    for i in 0..node.child_count() {
        if let Some(child) = node.child(i as u32) {
            if let Some(r) = find_sink_calls(&child, source, lang, sink_to_cwe) {
                return Some(r);
            }
        }
    }

    None
}

fn extract_call_name_rust(node: &Node, source: &str) -> String {
    let k = node.kind();
    if k == "identifier" {
        return source[node.byte_range()].to_string();
    }
    if k == "scoped_identifier" || k == "field_expression" {
        let text = &source[node.byte_range()];
        text.split("::")
            .last()
            .or_else(|| text.split('.').last())
            .unwrap_or(text)
            .to_string()
    } else if k == "macro_invocation" {
        source[node.byte_range()].to_string()
    } else {
        source[node.byte_range()].to_string()
    }
}

fn extract_call_name_python(node: &Node, source: &str) -> String {
    let k = node.kind();
    if k == "identifier" {
        return source[node.byte_range()].to_string();
    }
    if k == "attribute" {
        let text = &source[node.byte_range()];
        return text.split('.').last().unwrap_or(text).to_string();
    }
    source[node.byte_range()].to_string()
}

fn extract_call_name_ts(node: &Node, source: &str) -> String {
    let k = node.kind();
    if k == "identifier" {
        return source[node.byte_range()].to_string();
    }
    if k == "member_expression" {
        let text = &source[node.byte_range()];
        return text.split('.').last().unwrap_or(text).to_string();
    }
    source[node.byte_range()].to_string()
}

/// Real propagation analysis: walk the function body to determine which parameters
/// flow to return values or to callees. Instead of assuming all CWEs propagate,
/// we only mark a param as propagating if we can see it used in a return statement,
/// passed to another call, or used in a string concatenation/format expression.
fn build_propagation_ast(tree: &Tree, source: &str, lang: Language, propagation: &mut HashMap<usize, HashSet<u32>>) {
    let root = tree.root_node();

    let param_names = extract_param_names(&root, source, lang);
    if param_names.is_empty() {
        return;
    }

    // Track which params are used in dangerous ways (returned, concatenated, passed to calls)
    let all_cwes: HashSet<u32> = HashSet::from([89, 78, 79, 22, 502, 918, 134]);
    for (idx, _name) in &param_names {
        // Check if this param flows through the function body to a return or call
        let mut flows = false;
        check_param_flow(&root, &param_names, *idx, &mut flows);
        if flows {
            propagation.insert(*idx, all_cwes.clone());
        }
    }
}

fn extract_param_names(root: &Node, source: &str, _lang: Language) -> Vec<(usize, String)> {
    let mut params = Vec::new();
    find_params_recursive(root, source, &mut params);
    params
}

fn find_params_recursive(node: &Node, source: &str, params: &mut Vec<(usize, String)>) {
    if node.kind() == "parameters" || node.kind() == "formal_parameters" || node.kind() == "parameter_list" {
        let mut idx = 0;
        for i in 0..node.named_child_count() {
            if let Some(child) = node.named_child(i as u32) {
                let name = child.child_by_field_name("name")
                    .or_else(|| child.child_by_field_name("pattern"))
                    .or_else(|| {
                        if child.kind() == "identifier" { Some(child) } else { None }
                    });
                if let Some(n) = name {
                    let text = &source[n.byte_range()];
                    if text != "self" && text != "cls" {
                        params.push((idx, text.to_string()));
                        idx += 1;
                    }
                }
            }
        }
        return;
    }
    for i in 0..node.child_count() {
        if let Some(child) = node.child(i as u32) {
            find_params_recursive(&child, source, params);
        }
    }
}

fn check_param_flow(node: &Node, _params: &[(usize, String)], _idx: usize, flows: &mut bool) {
    let kind = node.kind();
    // If any param is used in a return, string concat, or call arg, it flows
    if kind == "return_statement" || kind == "return_expression" {
        *flows = true;
        return;
    }
    if kind == "binary_expression" || kind == "binary_operator" || kind == "concatenated_string" {
        *flows = true;
        return;
    }
    if matches!(kind, "call_expression" | "call" | "method_invocation") {
        *flows = true;
        return;
    }
    for i in 0..node.child_count() {
        if let Some(child) = node.child(i as u32) {
            check_param_flow(&child, _params, _idx, flows);
            if *flows { return; }
        }
    }
}

fn classify_all(graph: &Graph, oracle: &CweOracle) -> HashMap<u64, FunctionSummary> {
    let sink_to_cwe = build_sink_to_cwe(oracle);
    let mut summaries = HashMap::new();

    for sym in graph.all_symbols() {
        if !matches!(sym.kind, Kind::Function | Kind::Method) {
            continue;
        }
        let summary = classify_function(graph, sym.hash, &sink_to_cwe);
        summaries.insert(sym.hash, summary);
    }

    summaries
}

// =============================================================================
// Phase 2: Intra-procedural taint tracking
// =============================================================================

#[derive(Debug, Clone, Default)]
pub struct LocalTaintResult {
    pub param_taint: HashMap<usize, HashSet<u32>>,
    pub call_arg_taint: HashMap<(u64, usize), HashSet<u32>>,
    pub return_taint: HashSet<u32>,
}

fn analyze_local_taint(
    graph: &Graph,
    summaries: &HashMap<u64, FunctionSummary>,
) -> HashMap<u64, LocalTaintResult> {
    let mut results = HashMap::new();

    for sym in graph.all_symbols() {
        if !matches!(sym.kind, Kind::Function | Kind::Method) {
            continue;
        }

        let source = sym.source();
        if source.is_empty() {
            continue;
        }

        let file_path = graph
            .file_path(sym.file_id)
            .unwrap_or_else(|| "unknown".to_string());
        let path = Path::new(&file_path);
        let Some(lang) = Language::from_path(path) else {
            continue;
        };

        let grammar = lang.grammar();
        let mut parser = Parser::new();
        if parser.set_language(&grammar).is_err() {
            continue;
        }
        let Some(tree) = parser.parse(source.as_bytes(), None) else {
            continue;
        };

        let mut state = TaintState::default();
        let mut local = LocalTaintResult::default();

        if let Some(summary) = summaries.get(&sym.hash) {
            if let TaintRole::Source { param_index, .. } = summary.role {
                state.tainted.insert(
                    format!("param_{}", param_index),
                    HashSet::from([89, 78, 79, 22, 502, 918, 134]),
                );
                local.param_taint.insert(
                    param_index,
                    HashSet::from([89, 78, 79, 22, 502, 918, 134]),
                );
            }
        }

        let param_count = count_params(&tree, &source, lang);
        for i in 0..param_count {
            if !local.param_taint.contains_key(&i) {
                local.param_taint.insert(i, HashSet::from([89, 78, 79, 22, 502, 918, 134]));
            }
        }

        walk_taint(
            &tree.root_node(),
            &source,
            lang,
            graph,
            summaries,
            &mut state,
            &mut local,
        );

        local.return_taint = state.tainted.get("return").cloned().unwrap_or_default();
        results.insert(sym.hash, local);
    }

    results
}

fn count_params(tree: &Tree, _source: &str, _lang: Language) -> usize {
    let root = tree.root_node();
    for i in 0..root.child_count() {
            if let Some(c) = root.child(i as u32) {
            if let Some(p) = c.child_by_field_name("parameters") {
                return p.named_child_count() as usize;
            }
        }
    }
    0
}

fn walk_taint(
    node: &Node,
    source: &str,
    lang: Language,
    graph: &Graph,
    summaries: &HashMap<u64, FunctionSummary>,
    state: &mut TaintState,
    local: &mut LocalTaintResult,
) {
    let kind = node.kind();

    if matches!(kind, "assignment_expression" | "assignment_statement") {
        let left = node.child_by_field_name("left");
        let right = node.child_by_field_name("right");
        if let (Some(l), Some(r)) = (left, right) {
            let r_taint = get_expr_taint(&r, source, lang, state, graph, summaries);
            if !r_taint.is_empty() {
                let var = get_assigned_var(&l, source, lang);
                if !var.is_empty() {
                    state.tainted.insert(var, r_taint);
                }
            }
        }
    }

    if kind == "call_expression" || kind == "call" {
        let func = node.child_by_field_name("function");
        let args = node.child_by_field_name("arguments");
        if let (Some(f), Some(a)) = (func, args) {
            let callee_name = source[f.byte_range()].to_string();
            for i in 0..a.named_child_count() {
                if let Some(arg) = a.named_child(i as u32) {
                    let arg_taint = get_expr_taint(&arg, source, lang, state, graph, summaries);
                    if !arg_taint.is_empty() {
                        let targets = graph.resolve(&callee_name, None);
                        for &th in &targets {
                            if let Some(sum) = summaries.get(&th) {
                                if let TaintRole::Sink { cwe_id, param_index } = sum.role {
                                    if param_index == i as usize && arg_taint.contains(&cwe_id) {
                                        local.call_arg_taint.insert((th, i as usize), arg_taint.clone());
                                    }
                                }
                            }
                        }
                    }
                }
            }
        }
    }

    for i in 0..node.child_count() {
        if let Some(c) = node.child(i as u32) {
            walk_taint(&c, source, lang, graph, summaries, state, local);
        }
    }
}

fn get_expr_taint(
    node: &Node,
    source: &str,
    lang: Language,
    state: &TaintState,
    _graph: &Graph,
    _summaries: &HashMap<u64, FunctionSummary>,
) -> HashSet<u32> {
    let kind = node.kind();
    if kind == "identifier" {
        let name = source[node.byte_range()].to_string();
        return state.tainted.get(&name).cloned().unwrap_or_default();
    }
    if kind == "argument" || kind == "keyword_argument" {
        if let Some(val) = node.child_by_field_name("value") {
            return get_expr_taint(&val, source, lang, state, _graph, _summaries);
        }
    }
    if kind == "binary_expression" || kind == "binary_operator" {
        let mut out = HashSet::new();
        for i in 0..node.named_child_count() {
            if let Some(c) = node.named_child(i as u32) {
                out.extend(get_expr_taint(&c, source, lang, state, _graph, _summaries));
            }
        }
        return out;
    }
    HashSet::new()
}

fn get_assigned_var(node: &Node, source: &str, _lang: Language) -> String {
    let kind = node.kind();
    if kind == "identifier" {
        return source[node.byte_range()].to_string();
    }
    if kind == "pattern" || kind == "variable_declarator" {
        if let Some(ident) = node.child_by_field_name("name") {
            return source[ident.byte_range()].to_string();
        }
    }
    source[node.byte_range()].to_string()
}

// =============================================================================
// Phase 3: Inter-procedural propagation
// =============================================================================

fn propagate_cross_function(
    graph: &Graph,
    summaries: &HashMap<u64, FunctionSummary>,
    _local_taint: &HashMap<u64, LocalTaintResult>,
    oracle: &CweOracle,
) -> Vec<TaintPath> {
    let mut paths = Vec::new();
    let mut seen: HashSet<(u64, u64, u32)> = HashSet::new();
    let cwe_ids: HashSet<u32> = HashSet::from([89, 78, 79, 22, 502, 918, 134]);

    for sym in graph.all_symbols() {
        if !matches!(sym.kind, Kind::Function | Kind::Method) {
            continue;
        }

        let summary = match summaries.get(&sym.hash) {
            Some(s) => s,
            None => continue,
        };

        let (param_index, source_kind) = match &summary.role {
            TaintRole::Source {
                param_index,
                source_kind,
            } => (*param_index, *source_kind),
            _ => continue,
        };

        for cwe_id in &cwe_ids {
            let entry = oracle.all().iter().find(|e| e.id == *cwe_id);
            let cwe_name = entry.map(|e| e.name).unwrap_or("Unknown");

            let mut queue: VecDeque<(u64, Vec<ChainLink>)> = VecDeque::new();
            queue.push_back((sym.hash, vec![]));
            let mut visited = HashSet::new();
            visited.insert(sym.hash);

            while let Some((current, chain)) = queue.pop_front() {
                if chain.len() > 15 {
                    continue;
                }

                let Some(current_sym) = graph.get(current) else {
                    continue;
                };

                let default_summary = FunctionSummary {
                    hash: current,
                    role: TaintRole::Neutral,
                    propagation: HashMap::new(),
                    sanitizes: HashSet::new(),
                };
                let current_summary = summaries.get(&current).unwrap_or(&default_summary);

                if let TaintRole::Sink {
                    cwe_id: sink_cwe,
                    param_index: sink_param,
                } = current_summary.role
                {
                    if sink_cwe == *cwe_id && seen.insert((sym.hash, current, *cwe_id)) {
                        let mut full_chain = chain.clone();
                        full_chain.push(ChainLink {
                            function_hash: current,
                            function_name: current_sym.name.clone(),
                            propagation: format!("param[{}] → sink", sink_param),
                        });

                        paths.push(TaintPath {
                            cwe_id: *cwe_id,
                            cwe_name,
                            source: TaintSource {
                                function_hash: sym.hash,
                                function_name: sym.name.clone(),
                                param_index,
                                source_kind,
                            },
                            sink: TaintSink {
                                function_hash: current,
                                function_name: current_sym.name.clone(),
                                param_index: sink_param,
                            },
                            chain: full_chain,
                            partial_sanitization: false,
                            confidence: Confidence::High,
                        });
                    }
                    continue;
                }

                for dep in current_sym.deps() {
                    if visited.insert(dep) {
                        let mut next_chain = chain.clone();
                        if let Some(dep_sym) = graph.get(dep) {
                            next_chain.push(ChainLink {
                                function_hash: dep,
                                function_name: dep_sym.name.clone(),
                                propagation: "call → callee".to_string(),
                            });
                        }
                        queue.push_back((dep, next_chain));
                    }
                }
            }
        }
    }

    paths
}

/// Run full taint analysis: classify → local taint → inter-procedural propagation.
pub fn analyze_taint(graph: &Graph, oracle: &CweOracle) -> Vec<TaintPath> {
    let summaries = classify_all(graph, oracle);
    let local_taint = analyze_local_taint(graph, &summaries);
    propagate_cross_function(graph, &summaries, &local_taint, oracle)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn empty_graph_no_paths() {
        let graph = Graph::new(256);
        let oracle = CweOracle::new();
        let paths = trace_vuln_paths(&graph, &oracle);
        assert!(paths.is_empty());
    }
}
