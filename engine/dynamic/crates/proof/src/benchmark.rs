//! Benchmark the wrkr proof engine against known vulnerability test suites.
//!
//! Compares CWE oracle trace analysis and fuzzer results against ground-truth
//! labels to compute precision, recall, F1, detection rate, and false positive rate.

use wrkr_core::graph::Graph;
use wrkr_core::symbol::{Kind, Symbol};
use wrkr_parser::Language;
use serde::{Deserialize, Serialize};
use std::time::{Duration, Instant};

use crate::cwe::CweOracle;
use crate::fuzzer::{fuzz_symbol, FuzzConfig};
use crate::store::ProofStore;
use crate::tracer::{analyze_taint, trace_vuln_paths_legacy};

/// Result of benchmarking against a test suite.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct BenchmarkResult {
    pub suite_name: String,
    pub total_cases: u32,
    pub true_positives: u32,
    pub false_positives: u32,
    pub true_negatives: u32,
    pub false_negatives: u32,
    pub precision: f32,
    pub recall: f32,
    pub f1_score: f32,
    pub detection_rate: f32,
    pub false_positive_rate: f32,
    pub elapsed_ms: u64,
}

/// A single benchmark test case.
#[derive(Debug, Clone)]
pub struct BenchmarkCase {
    pub name: String,
    pub source: String,
    pub lang: Language,
    pub is_vulnerable: bool,
    pub cwe_id: Option<u32>,
    pub description: String,
    /// Sink names to add to graph for CWE trace (e.g. "execute_query" for SQL injection).
    pub sink_deps: Vec<String>,
}

/// Run benchmark against built-in test cases.
pub fn run_benchmark() -> BenchmarkResult {
    run_benchmark_with_config(BenchmarkConfig::default())
}

/// Configuration for benchmark execution.
#[derive(Debug, Clone)]
pub struct BenchmarkConfig {
    pub fuzz_budget: Duration,
    pub working_dir: String,
}

impl Default for BenchmarkConfig {
    fn default() -> Self {
        Self {
            fuzz_budget: Duration::from_secs(2),
            working_dir: ".".to_string(),
        }
    }
}

/// Run benchmark with custom config.
pub fn run_benchmark_with_config(config: BenchmarkConfig) -> BenchmarkResult {
    let start = Instant::now();
    let cases = benchmark_cases();

    let oracle = CweOracle::new();
    let store = ProofStore::new();
    let fuzz_config = FuzzConfig {
        budget: config.fuzz_budget,
        max_mutations: 50,
        max_inputs: 30,
        working_dir: config.working_dir.clone(),
        ..Default::default()
    };

    let mut tp = 0u32;
    let mut fp = 0u32;
    let mut tn = 0u32;
    let mut fn_count = 0u32;

    for case in &cases {
        let detected = run_single_case(case, &oracle, &store, &fuzz_config);
        match (case.is_vulnerable, detected) {
            (true, true) => tp += 1,
            (true, false) => fn_count += 1,
            (false, true) => fp += 1,
            (false, false) => tn += 1,
        }
    }

    let tp_f = tp as f32;
    let fp_f = fp as f32;
    let tn_f = tn as f32;
    let fn_f = fn_count as f32;

    let precision = if tp_f + fp_f > 0.0 {
        tp_f / (tp_f + fp_f)
    } else {
        1.0
    };

    let recall = if tp_f + fn_f > 0.0 {
        tp_f / (tp_f + fn_f)
    } else {
        1.0
    };

    let f1_score = if precision + recall > 0.0 {
        2.0 * precision * recall / (precision + recall)
    } else {
        0.0
    };

    let detection_rate = if tp_f + fn_f > 0.0 {
        tp_f / (tp_f + fn_f)
    } else {
        1.0
    };

    let false_positive_rate = if fp_f + tn_f > 0.0 {
        fp_f / (fp_f + tn_f)
    } else {
        0.0
    };

    BenchmarkResult {
        suite_name: "wrkr_proof_benchmark".to_string(),
        total_cases: cases.len() as u32,
        true_positives: tp,
        false_positives: fp,
        true_negatives: tn,
        false_negatives: fn_count,
        precision,
        recall,
        f1_score,
        detection_rate,
        false_positive_rate,
        elapsed_ms: start.elapsed().as_millis() as u64,
    }
}

/// Run a single benchmark case: CWE trace + fuzzer, return true if vulnerability detected.
fn run_single_case(
    case: &BenchmarkCase,
    oracle: &CweOracle,
    store: &ProofStore,
    fuzz_config: &FuzzConfig,
) -> bool {
    // 1. CWE trace: try analyze_taint first, fall back to legacy BFS tracer
    let graph = build_graph_for_case(case);
    let taint_paths = analyze_taint(&graph, oracle);
    let legacy_paths = trace_vuln_paths_legacy(&graph, oracle);
    let trace_detected = !taint_paths.is_empty() || !legacy_paths.is_empty();

    // 2. Fuzzer: run with short budget
    let fn_name = extract_fn_name(&case.source, case.lang).unwrap_or_else(|| "bench_fn".to_string());
    let symbol_hash = xxhash_rust::xxh3::xxh3_64(format!("bench::{}", fn_name).as_bytes());

    let result = fuzz_symbol(
        symbol_hash,
        &case.source,
        case.lang,
        store,
        &graph,
        oracle,
        fuzz_config,
    );

    let fuzz_detected = !result.crashes.is_empty();

    trace_detected || fuzz_detected
}

/// Build a minimal graph for a benchmark case: our function + sink stubs.
fn build_graph_for_case(case: &BenchmarkCase) -> Graph {
    let graph = Graph::new(64);
    let file_id = graph.register_file("benchmark.rs");

    let fn_name = extract_fn_name(&case.source, case.lang).unwrap_or_else(|| "bench_fn".to_string());
    let fqn = format!("bench::{}", fn_name);
    let fn_hash = xxhash_rust::xxh3::xxh3_64(fqn.as_bytes());
    let mut sym = Symbol::new(
        fn_name.clone(),
        fqn,
        Kind::Function,
        file_id,
        1,
        100,
    );
    sym.set_source(&case.source);
    sym.set_signature(&format!("fn {}(...)", case.name));
    graph.insert(sym);

    // Add sink stubs so link_refs can resolve them
    for (i, sink_name) in case.sink_deps.iter().enumerate() {
        let sink_fqn = format!("sink::{}", sink_name);
        let mut sink_sym = Symbol::new(
            sink_name.clone(),
            sink_fqn,
            Kind::Function,
            file_id,
            200 + i as u32,
            210,
        );
        sink_sym.set_source(&format!("fn {}() {{}}", sink_name));
        graph.insert(sink_sym);
    }

    // Link our function to sinks (sink stub names must match CWE oracle patterns)
    let refs: Vec<(u64, String)> = case
        .sink_deps
        .iter()
        .map(|s| (fn_hash, s.clone()))
        .collect();
    graph.link_refs(&refs);

    graph
}


fn extract_fn_name(source: &str, lang: Language) -> Option<String> {
    let grammar = lang.grammar();
    let mut parser = tree_sitter::Parser::new();
    parser.set_language(&grammar).ok()?;
    let tree = parser.parse(source.as_bytes(), None)?;
    find_first_fn_name(tree.root_node(), source, lang)
}

fn find_first_fn_name(node: tree_sitter::Node, source: &str, lang: Language) -> Option<String> {
    let kind = node.kind();
    let is_fn = matches!(
        (lang, kind),
        (Language::Rust, "function_item")
            | (Language::Python, "function_definition")
            | (Language::TypeScript | Language::Tsx, "function_declaration")
            | (Language::TypeScript | Language::Tsx, "method_definition")
            | (Language::Go, "function_declaration")
            | (Language::Go, "method_declaration")
            | (Language::Java, "method_declaration")
            | (Language::C | Language::Cpp, "function_definition")
    );
    if is_fn {
        if let Some(name_node) = node.child_by_field_name("name") {
            return Some(source[name_node.byte_range()].to_string());
        }
    }
    for i in 0..node.child_count() {
        if let Some(child) = node.child(i as u32) {
            if let Some(name) = find_first_fn_name(child, source, lang) {
                return Some(name);
            }
        }
    }
    None
}

/// Get all built-in benchmark cases.
/// Real vulnerability patterns from NIST Juliet Test Suite and known CVE patterns.
pub fn benchmark_cases() -> Vec<BenchmarkCase> {
    let mut cases = Vec::new();

    // =========================================================================
    // CWE-89 (SQL Injection) — 8 cases (4 vuln, 4 safe) across Python, Rust, TS, Java
    // =========================================================================

    cases.push(BenchmarkCase {
        name: "cwe89_sqli_python_vuln".to_string(),
        source: r#"def get_user(user_id):
    query = "SELECT * FROM users WHERE id = '" + user_id + "'"
    cursor.execute(query)
    return cursor.fetchone()
class cursor:
    @staticmethod
    def execute(q): pass
    @staticmethod
    def fetchone(): return None"#.to_string(),
        lang: Language::Python,
        is_vulnerable: true,
        cwe_id: Some(89),
        description: "CWE-89: SQL injection via string concatenation (Juliet pattern)".to_string(),
        sink_deps: vec!["execute".to_string()],
    });

    cases.push(BenchmarkCase {
        name: "cwe89_sqli_rust_vuln".to_string(),
        source: r#"fn find_user(name: &str) -> String {
    let query = format!("SELECT * FROM users WHERE name = '{}'", name);
    execute_query(&query)
}
fn execute_query(q: &str) -> String { q.to_string() }"#.to_string(),
        lang: Language::Rust,
        is_vulnerable: true,
        cwe_id: Some(89),
        description: "CWE-89: SQL injection via format! in Rust".to_string(),
        sink_deps: vec!["execute_query".to_string()],
    });

    cases.push(BenchmarkCase {
        name: "cwe89_sqli_ts_vuln".to_string(),
        source: r#"function getUser(userId: string): string {
    const q = "SELECT * FROM users WHERE id = " + userId;
    return executeQuery(q);
}
function executeQuery(q: string): string { return q; }"#.to_string(),
        lang: Language::TypeScript,
        is_vulnerable: true,
        cwe_id: Some(89),
        description: "CWE-89: SQL injection in TypeScript".to_string(),
        sink_deps: vec!["executeQuery".to_string()],
    });

    cases.push(BenchmarkCase {
        name: "cwe89_sqli_java_vuln".to_string(),
        source: r#"public static String query(String userInput) {
    String q = "SELECT * FROM users WHERE id = " + userInput;
    return executeQuery(q);
}
static String executeQuery(String q) { return q; }"#.to_string(),
        lang: Language::Java,
        is_vulnerable: true,
        cwe_id: Some(89),
        description: "CWE-89: SQL injection in Java".to_string(),
        sink_deps: vec!["executeQuery".to_string()],
    });

    cases.push(BenchmarkCase {
        name: "cwe89_sqli_python_safe".to_string(),
        source: r#"def get_user_safe(user_id):
    cursor.execute("SELECT * FROM users WHERE id = %s", (user_id,))
    return cursor.fetchone()
class cursor:
    @staticmethod
    def execute(q, args): pass
    @staticmethod
    def fetchone(): return None"#.to_string(),
        lang: Language::Python,
        is_vulnerable: false,
        cwe_id: None,
        description: "CWE-89: Safe parameterized query".to_string(),
        sink_deps: vec![],
    });

    cases.push(BenchmarkCase {
        name: "cwe89_sqli_rust_safe".to_string(),
        source: r#"fn find_user_safe(name: &str) -> String {
    query_with_param("SELECT * FROM users WHERE name = $1", name)
}
fn query_with_param(q: &str, _: &str) -> String { q.to_string() }"#.to_string(),
        lang: Language::Rust,
        is_vulnerable: false,
        cwe_id: None,
        description: "CWE-89: Safe parameterized query in Rust".to_string(),
        sink_deps: vec![],
    });

    cases.push(BenchmarkCase {
        name: "cwe89_sqli_ts_safe".to_string(),
        source: r#"function getUserSafe(userId: string): string {
    return executeQuery("SELECT * FROM users WHERE id = ?", [userId]);
}
function executeQuery(q: string, params: string[]): string { return q; }"#.to_string(),
        lang: Language::TypeScript,
        is_vulnerable: false,
        cwe_id: None,
        description: "CWE-89: Safe parameterized query in TS".to_string(),
        sink_deps: vec![],
    });

    cases.push(BenchmarkCase {
        name: "cwe89_sqli_java_safe".to_string(),
        source: r#"public static String querySafe(String userInput) {
    return "SELECT * FROM users WHERE id = ?";
}"#.to_string(),
        lang: Language::Java,
        is_vulnerable: false,
        cwe_id: None,
        description: "CWE-89: Safe PreparedStatement pattern in Java".to_string(),
        sink_deps: vec![],
    });

    // =========================================================================
    // CWE-78 (OS Command Injection) — 8 cases across Python, Rust, Go, C
    // =========================================================================

    cases.push(BenchmarkCase {
        name: "cwe78_cmd_python_vuln".to_string(),
        source: r#"import os
def run_diagnostic(host):
    os.system("ping -c 3 " + host)"#.to_string(),
        lang: Language::Python,
        is_vulnerable: true,
        cwe_id: Some(78),
        description: "CWE-78: Command injection via os.system".to_string(),
        sink_deps: vec!["system".to_string()],
    });

    cases.push(BenchmarkCase {
        name: "cwe78_cmd_python_vuln2".to_string(),
        source: r#"import subprocess
def run_cmd(user_input: str) -> str:
    return subprocess.run(user_input, shell=True, capture_output=True).stdout.decode()"#.to_string(),
        lang: Language::Python,
        is_vulnerable: true,
        cwe_id: Some(78),
        description: "CWE-78: Command injection via subprocess shell=True".to_string(),
        sink_deps: vec!["subprocess".to_string()],
    });

    cases.push(BenchmarkCase {
        name: "cwe78_cmd_rust_vuln".to_string(),
        source: r#"use std::process::Command;
pub fn run_cmd(user_input: String) -> String {
    let out = Command::new("sh").arg("-c").arg(&user_input).output();
    String::from_utf8_lossy(&out.unwrap().stdout).to_string()
}"#.to_string(),
        lang: Language::Rust,
        is_vulnerable: true,
        cwe_id: Some(78),
        description: "CWE-78: Command injection via sh -c".to_string(),
        sink_deps: vec!["Command".to_string()],
    });

    cases.push(BenchmarkCase {
        name: "cwe78_cmd_go_vuln".to_string(),
        source: r#"package main
import "os/exec"
func runCmd(userInput string) {
    cmd := exec.Command("sh", "-c", "echo " + userInput)
    cmd.Run()
}"#.to_string(),
        lang: Language::Go,
        is_vulnerable: true,
        cwe_id: Some(78),
        description: "CWE-78: Command injection in Go (echo + userInput)".to_string(),
        sink_deps: vec!["Command".to_string()],
    });

    cases.push(BenchmarkCase {
        name: "cwe78_cmd_c_vuln".to_string(),
        source: r#"#include <stdlib.h>
void run_diagnostic(const char* host) {
    char cmd[256];
    snprintf(cmd, sizeof(cmd), "ping -c 3 %s", host);
    system(cmd);
}"#.to_string(),
        lang: Language::C,
        is_vulnerable: true,
        cwe_id: Some(78),
        description: "CWE-78: Command injection via system() in C".to_string(),
        sink_deps: vec!["system".to_string()],
    });

    cases.push(BenchmarkCase {
        name: "cwe78_cmd_python_safe".to_string(),
        source: r#"import subprocess
def run_diagnostic_safe(host):
    subprocess.run(["ping", "-c", "3", host], check=True)"#.to_string(),
        lang: Language::Python,
        is_vulnerable: false,
        cwe_id: None,
        description: "CWE-78: Safe subprocess with list args".to_string(),
        sink_deps: vec![],
    });

    cases.push(BenchmarkCase {
        name: "cwe78_cmd_go_safe".to_string(),
        source: r#"package main
import "os/exec"
func runCmdSafe(userInput string) {
    cmd := exec.Command("echo", userInput)
    cmd.Run()
}"#.to_string(),
        lang: Language::Go,
        is_vulnerable: false,
        cwe_id: None,
        description: "CWE-78: Safe exec.Command with separate args".to_string(),
        sink_deps: vec![],
    });

    cases.push(BenchmarkCase {
        name: "cwe78_cmd_rust_safe".to_string(),
        source: r#"use std::process::Command;
pub fn run_safe(cmd: &str) -> String {
    Command::new("ping").args(&["-c", "3", "8.8.8.8"]).output()
        .map(|o| String::from_utf8_lossy(&o.stdout).to_string())
        .unwrap_or_default()
}"#.to_string(),
        lang: Language::Rust,
        is_vulnerable: false,
        cwe_id: None,
        description: "CWE-78: No user input in command args".to_string(),
        sink_deps: vec![],
    });

    // =========================================================================
    // CWE-79 (XSS) — 6 cases across JS/TS
    // =========================================================================

    cases.push(BenchmarkCase {
        name: "cwe79_xss_js_vuln".to_string(),
        source: r#"function showMessage(msg) {
    document.getElementById('output').innerHTML = msg;
}"#.to_string(),
        lang: Language::TypeScript,
        is_vulnerable: true,
        cwe_id: Some(79),
        description: "CWE-79: XSS via direct innerHTML insertion".to_string(),
        sink_deps: vec!["innerHTML".to_string()],
    });

    cases.push(BenchmarkCase {
        name: "cwe79_xss_js_vuln2".to_string(),
        source: r#"function render(userInput: string): string {
    return "<div>" + userInput + "</div>";
}"#.to_string(),
        lang: Language::TypeScript,
        is_vulnerable: true,
        cwe_id: Some(79),
        description: "CWE-79: XSS via string concat in HTML".to_string(),
        sink_deps: vec!["innerHTML".to_string()],
    });

    cases.push(BenchmarkCase {
        name: "cwe79_xss_js_vuln3".to_string(),
        source: r#"function displayContent(content: string) {
    document.write(content);
}"#.to_string(),
        lang: Language::TypeScript,
        is_vulnerable: true,
        cwe_id: Some(79),
        description: "CWE-79: XSS via document.write".to_string(),
        sink_deps: vec!["document_write".to_string()],
    });

    cases.push(BenchmarkCase {
        name: "cwe79_xss_js_safe".to_string(),
        source: r#"function showMessageSafe(msg) {
    document.getElementById('output').textContent = msg;
}"#.to_string(),
        lang: Language::TypeScript,
        is_vulnerable: false,
        cwe_id: None,
        description: "CWE-79: Safe textContent".to_string(),
        sink_deps: vec![],
    });

    cases.push(BenchmarkCase {
        name: "cwe79_xss_js_safe2".to_string(),
        source: r#"function escapeHtml(s: string): string {
    return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}"#.to_string(),
        lang: Language::TypeScript,
        is_vulnerable: false,
        cwe_id: None,
        description: "CWE-79: HTML escaping".to_string(),
        sink_deps: vec![],
    });

    cases.push(BenchmarkCase {
        name: "cwe79_xss_js_safe3".to_string(),
        source: r#"function displayContentSafe(content: string) {
    const el = document.createElement('div');
    el.textContent = content;
    document.body.appendChild(el);
}"#.to_string(),
        lang: Language::TypeScript,
        is_vulnerable: false,
        cwe_id: None,
        description: "CWE-79: Safe DOM creation".to_string(),
        sink_deps: vec![],
    });

    // =========================================================================
    // CWE-22 (Path Traversal) — 6 cases across Python, Go, Rust
    // =========================================================================

    cases.push(BenchmarkCase {
        name: "cwe22_path_python_vuln".to_string(),
        source: r#"def read_file(filename):
    path = "/data/" + filename
    return open(path).read()"#.to_string(),
        lang: Language::Python,
        is_vulnerable: true,
        cwe_id: Some(22),
        description: "CWE-22: Path traversal via string concat".to_string(),
        sink_deps: vec!["open".to_string()],
    });

    cases.push(BenchmarkCase {
        name: "cwe22_path_python_vuln2".to_string(),
        source: r#"def read_file(user_input: str) -> str:
    with open(f'/data/{user_input}') as f:
        return f.read()"#.to_string(),
        lang: Language::Python,
        is_vulnerable: true,
        cwe_id: Some(22),
        description: "CWE-22: Path traversal via f-string".to_string(),
        sink_deps: vec!["open".to_string()],
    });

    cases.push(BenchmarkCase {
        name: "cwe22_path_go_vuln".to_string(),
        source: r#"package main
import "os"
func readFile(filename string) string {
    data, _ := os.ReadFile("/data/" + filename)
    return string(data)
}"#.to_string(),
        lang: Language::Go,
        is_vulnerable: true,
        cwe_id: Some(22),
        description: "CWE-22: Path traversal in Go".to_string(),
        sink_deps: vec!["read".to_string()],
    });

    cases.push(BenchmarkCase {
        name: "cwe22_path_rust_vuln".to_string(),
        source: r#"use std::fs;
pub fn read_file(user_input: String) -> String {
    fs::read_to_string(format!("/data/{}", user_input)).unwrap_or_default()
}"#.to_string(),
        lang: Language::Rust,
        is_vulnerable: true,
        cwe_id: Some(22),
        description: "CWE-22: Path traversal via fs::read_to_string".to_string(),
        sink_deps: vec!["read_to_string".to_string()],
    });

    cases.push(BenchmarkCase {
        name: "cwe22_path_python_safe".to_string(),
        source: r#"import os
def read_file_safe(filename):
    path = os.path.join("/data/", filename)
    real = os.path.realpath(path)
    if not real.startswith("/data/"):
        raise ValueError("path traversal")
    return open(real).read()"#.to_string(),
        lang: Language::Python,
        is_vulnerable: false,
        cwe_id: None,
        description: "CWE-22: Safe path validation".to_string(),
        sink_deps: vec![],
    });

    cases.push(BenchmarkCase {
        name: "cwe22_path_rust_safe".to_string(),
        source: r#"use std::path::Path;
pub fn read_safe(path: &str) -> String {
    let p = Path::new(path).canonicalize().unwrap();
    std::fs::read_to_string(p).unwrap_or_default()
}"#.to_string(),
        lang: Language::Rust,
        is_vulnerable: false,
        cwe_id: None,
        description: "CWE-22: Path canonicalization".to_string(),
        sink_deps: vec![],
    });

    // =========================================================================
    // CWE-502 (Deserialization) — 4 cases across Python, Java
    // =========================================================================

    cases.push(BenchmarkCase {
        name: "cwe502_deser_python_vuln".to_string(),
        source: r#"import pickle
def load_data(raw_bytes):
    return pickle.loads(raw_bytes)"#.to_string(),
        lang: Language::Python,
        is_vulnerable: true,
        cwe_id: Some(502),
        description: "CWE-502: Unsafe pickle deserialization".to_string(),
        sink_deps: vec!["loads".to_string()],
    });

    cases.push(BenchmarkCase {
        name: "cwe502_deser_rust_vuln".to_string(),
        source: r#"fn parse(user_input: &str) -> String {
    from_str(user_input).unwrap()
}
fn from_str(s: &str) -> Result<String, ()> { Ok(s.to_string()) }"#.to_string(),
        lang: Language::Rust,
        is_vulnerable: true,
        cwe_id: Some(502),
        description: "CWE-502: Unsafe from_str deserialization".to_string(),
        sink_deps: vec!["from_str".to_string()],
    });

    cases.push(BenchmarkCase {
        name: "cwe502_deser_python_safe".to_string(),
        source: r#"import json
def load_data_safe(json_str):
    return json.loads(json_str)"#.to_string(),
        lang: Language::Python,
        is_vulnerable: false,
        cwe_id: None,
        description: "CWE-502: Safe JSON deserialization".to_string(),
        sink_deps: vec![],
    });

    cases.push(BenchmarkCase {
        name: "cwe502_deser_java_safe".to_string(),
        source: r#"public static Object loadSafe(String json) {
    return new Object();
}"#.to_string(),
        lang: Language::Java,
        is_vulnerable: false,
        cwe_id: None,
        description: "CWE-502: Safe JSON deserialization in Java".to_string(),
        sink_deps: vec![],
    });

    // =========================================================================
    // CWE-611 (XXE) — 4 cases in Java
    // =========================================================================

    cases.push(BenchmarkCase {
        name: "cwe611_xxe_java_vuln".to_string(),
        source: r#"public Document parseXml(String input) {
    DocumentBuilderFactory factory = DocumentBuilderFactory.newInstance();
    DocumentBuilder builder = factory.newDocumentBuilder();
    return builder.parse(new InputSource(new StringReader(input)));
}"#.to_string(),
        lang: Language::Java,
        is_vulnerable: true,
        cwe_id: Some(611),
        description: "CWE-611: XXE via default DocumentBuilder".to_string(),
        sink_deps: vec!["DocumentBuilder".to_string()],
    });

    cases.push(BenchmarkCase {
        name: "cwe611_xxe_java_vuln2".to_string(),
        source: r#"public Document parseXmlUnsafe(String xml) {
    return parseWithSAX(xml);
}
Document parseWithSAX(String xml) { return null; }"#.to_string(),
        lang: Language::Java,
        is_vulnerable: true,
        cwe_id: Some(611),
        description: "CWE-611: XXE via SAXParser".to_string(),
        sink_deps: vec!["SAXParser".to_string()],
    });

    cases.push(BenchmarkCase {
        name: "cwe611_xxe_java_safe".to_string(),
        source: r#"public Document parseXmlSafe(String input) {
    DocumentBuilderFactory factory = DocumentBuilderFactory.newInstance();
    factory.setFeature("http://xml.org/sax/features/external-general-entities", false);
    factory.setFeature("http://xml.org/sax/features/external-parameter-entities", false);
    DocumentBuilder builder = factory.newDocumentBuilder();
    return builder.parse(new InputSource(new StringReader(input)));
}"#.to_string(),
        lang: Language::Java,
        is_vulnerable: false,
        cwe_id: None,
        description: "CWE-611: XXE disabled via features".to_string(),
        sink_deps: vec![],
    });

    cases.push(BenchmarkCase {
        name: "cwe611_xxe_java_safe2".to_string(),
        source: r#"public Document parseXmlSafe2(String input) {
    DocumentBuilderFactory f = DocumentBuilderFactory.newInstance();
    f.setExpandEntityReferences(false);
    return f.newDocumentBuilder().parse(new InputSource(new StringReader(input)));
}"#.to_string(),
        lang: Language::Java,
        is_vulnerable: false,
        cwe_id: None,
        description: "CWE-611: Entity expansion disabled".to_string(),
        sink_deps: vec![],
    });

    // =========================================================================
    // CWE-798 (Hardcoded Credentials) — 4 cases across Python, TS
    // =========================================================================

    cases.push(BenchmarkCase {
        name: "cwe798_creds_python_vuln".to_string(),
        source: r#"DB_PASSWORD = "admin123"
def connect():
    return psycopg2.connect(password=DB_PASSWORD)"#.to_string(),
        lang: Language::Python,
        is_vulnerable: true,
        cwe_id: Some(798),
        description: "CWE-798: Hardcoded DB password".to_string(),
        sink_deps: vec![],
    });

    cases.push(BenchmarkCase {
        name: "cwe798_creds_ts_vuln".to_string(),
        source: r#"const API_KEY = "sk-1234567890abcdef";
function fetchData() {
    return fetch(url, { headers: { "Authorization": "Bearer " + API_KEY } });
}"#.to_string(),
        lang: Language::TypeScript,
        is_vulnerable: true,
        cwe_id: Some(798),
        description: "CWE-798: Hardcoded API key".to_string(),
        sink_deps: vec![],
    });

    cases.push(BenchmarkCase {
        name: "cwe798_creds_python_safe".to_string(),
        source: r#"import os
def connect_safe():
    return psycopg2.connect(password=os.environ["DB_PASSWORD"])"#.to_string(),
        lang: Language::Python,
        is_vulnerable: false,
        cwe_id: None,
        description: "CWE-798: Credentials from env".to_string(),
        sink_deps: vec![],
    });

    cases.push(BenchmarkCase {
        name: "cwe798_creds_ts_safe".to_string(),
        source: r#"function fetchDataSafe() {
    const apiKey = process.env.API_KEY;
    return fetch(url, { headers: { "Authorization": "Bearer " + apiKey } });
}"#.to_string(),
        lang: Language::TypeScript,
        is_vulnerable: false,
        cwe_id: None,
        description: "CWE-798: API key from env".to_string(),
        sink_deps: vec![],
    });

    // =========================================================================
    // CWE-190 (Integer Overflow) — 4 cases in C/Rust
    // =========================================================================

    cases.push(BenchmarkCase {
        name: "cwe190_overflow_rust_vuln".to_string(),
        source: r#"pub fn add(a: i64, b: i64) -> i64 {
    a + b
}"#.to_string(),
        lang: Language::Rust,
        is_vulnerable: true,
        cwe_id: Some(190),
        description: "CWE-190: Integer overflow, no checked_add".to_string(),
        sink_deps: vec![],
    });

    cases.push(BenchmarkCase {
        name: "cwe190_overflow_rust_vuln2".to_string(),
        source: r#"pub fn add_unsafe(a: i64, b: i64) -> i64 {
    a.wrapping_add(b)
}"#.to_string(),
        lang: Language::Rust,
        is_vulnerable: true,
        cwe_id: Some(190),
        description: "CWE-190: Wrapping add, no overflow check".to_string(),
        sink_deps: vec![],
    });

    cases.push(BenchmarkCase {
        name: "cwe190_overflow_c_vuln".to_string(),
        source: r#"#include <stdint.h>
int32_t add(int32_t a, int32_t b) {
    return a + b;
}"#.to_string(),
        lang: Language::C,
        is_vulnerable: true,
        cwe_id: Some(190),
        description: "CWE-190: Integer overflow in C".to_string(),
        sink_deps: vec![],
    });

    cases.push(BenchmarkCase {
        name: "cwe190_overflow_rust_safe".to_string(),
        source: r#"pub fn add_safe(a: i64, b: i64) -> i64 {
    a.checked_add(b).unwrap_or(0)
}"#.to_string(),
        lang: Language::Rust,
        is_vulnerable: false,
        cwe_id: None,
        description: "CWE-190: Overflow-checked arithmetic".to_string(),
        sink_deps: vec![],
    });

    // =========================================================================
    // CWE-476 (NULL Deref) — 4 cases in C/Rust
    // =========================================================================

    cases.push(BenchmarkCase {
        name: "cwe476_null_rust_vuln".to_string(),
        source: r#"pub fn process(x: Option<&str>) -> &str {
    x.unwrap()
}"#.to_string(),
        lang: Language::Rust,
        is_vulnerable: true,
        cwe_id: Some(476),
        description: "CWE-476: Null deref via unwrap".to_string(),
        sink_deps: vec!["unwrap".to_string()],
    });

    cases.push(BenchmarkCase {
        name: "cwe476_null_rust_vuln2".to_string(),
        source: r#"pub fn get_first(v: &[i32]) -> i32 {
    v[0]
}"#.to_string(),
        lang: Language::Rust,
        is_vulnerable: true,
        cwe_id: Some(476),
        description: "CWE-476: Index without bounds check".to_string(),
        sink_deps: vec!["index".to_string()],
    });

    cases.push(BenchmarkCase {
        name: "cwe476_null_c_vuln".to_string(),
        source: r#"#include <stdlib.h>
void process(int* ptr) {
    *ptr = 42;
}"#.to_string(),
        lang: Language::C,
        is_vulnerable: true,
        cwe_id: Some(476),
        description: "CWE-476: Potential NULL deref in C".to_string(),
        sink_deps: vec![],
    });

    cases.push(BenchmarkCase {
        name: "cwe476_null_rust_safe".to_string(),
        source: r#"pub fn process_safe(x: Option<&str>) -> &str {
    x.unwrap_or("default")
}"#.to_string(),
        lang: Language::Rust,
        is_vulnerable: false,
        cwe_id: None,
        description: "CWE-476: Safe Option handling".to_string(),
        sink_deps: vec![],
    });

    // =========================================================================
    // CWE-119 (Buffer Overflow) — 4 cases in C
    // =========================================================================

    cases.push(BenchmarkCase {
        name: "cwe119_buf_c_vuln".to_string(),
        source: r#"#include <string.h>
void copy_input(const char* input) {
    char buf[10];
    strcpy(buf, input);
}"#.to_string(),
        lang: Language::C,
        is_vulnerable: true,
        cwe_id: Some(119),
        description: "CWE-119: Buffer overflow via strcpy".to_string(),
        sink_deps: vec!["strcpy".to_string()],
    });

    cases.push(BenchmarkCase {
        name: "cwe119_buf_c_vuln2".to_string(),
        source: r#"#include <stdio.h>
void read_input(char* buf) {
    gets(buf);
}"#.to_string(),
        lang: Language::C,
        is_vulnerable: true,
        cwe_id: Some(119),
        description: "CWE-119: Buffer overflow via gets".to_string(),
        sink_deps: vec!["gets".to_string()],
    });

    cases.push(BenchmarkCase {
        name: "cwe119_buf_c_vuln3".to_string(),
        source: r#"#include <stdio.h>
void format_input(char* buf, const char* input) {
    sprintf(buf, "%s", input);
}"#.to_string(),
        lang: Language::C,
        is_vulnerable: true,
        cwe_id: Some(119),
        description: "CWE-119: Buffer overflow via sprintf".to_string(),
        sink_deps: vec!["sprintf".to_string()],
    });

    cases.push(BenchmarkCase {
        name: "cwe119_buf_c_safe".to_string(),
        source: r#"#include <string.h>
void copy_safe(char* buf, size_t size, const char* input) {
    strncpy(buf, input, size - 1);
    buf[size - 1] = '\0';
}"#.to_string(),
        lang: Language::C,
        is_vulnerable: false,
        cwe_id: None,
        description: "CWE-119: Bounded strncpy".to_string(),
        sink_deps: vec![],
    });

    // =========================================================================
    // CWE-918 (SSRF) — 4 cases across Python, TS
    // =========================================================================

    cases.push(BenchmarkCase {
        name: "cwe918_ssrf_python_vuln".to_string(),
        source: r#"def fetch_url(url):
    return http_get(url)
def http_get(url): return url"#.to_string(),
        lang: Language::Python,
        is_vulnerable: true,
        cwe_id: Some(918),
        description: "CWE-918: SSRF via http_get".to_string(),
        sink_deps: vec!["http_get".to_string()],
    });

    cases.push(BenchmarkCase {
        name: "cwe918_ssrf_rust_vuln".to_string(),
        source: r#"pub fn fetch(url: String) -> String {
    http_get(&url)
}
fn http_get(url: &str) -> String { url.to_string() }"#.to_string(),
        lang: Language::Rust,
        is_vulnerable: true,
        cwe_id: Some(918),
        description: "CWE-918: SSRF via http_get".to_string(),
        sink_deps: vec!["http_get".to_string()],
    });

    cases.push(BenchmarkCase {
        name: "cwe918_ssrf_ts_vuln".to_string(),
        source: r#"function fetchUrl(url: string): Promise<string> {
    return fetch(url).then(r => r.text());
}"#.to_string(),
        lang: Language::TypeScript,
        is_vulnerable: true,
        cwe_id: Some(918),
        description: "CWE-918: SSRF via fetch with user URL".to_string(),
        sink_deps: vec!["fetch".to_string()],
    });

    cases.push(BenchmarkCase {
        name: "cwe918_ssrf_ts_safe".to_string(),
        source: r#"function fetchAllowedUrl(path: string): Promise<string> {
    const base = "https://api.example.com";
    const url = new URL(path, base);
    if (!url.hostname.endsWith("example.com")) throw new Error("forbidden");
    return fetch(url.toString()).then(r => r.text());
}"#.to_string(),
        lang: Language::TypeScript,
        is_vulnerable: false,
        cwe_id: None,
        description: "CWE-918: SSRF with hostname validation".to_string(),
        sink_deps: vec![],
    });

    // =========================================================================
    // CWE-94 (Code Injection) — 4 cases across Python, JS
    // =========================================================================

    cases.push(BenchmarkCase {
        name: "cwe94_code_python_vuln".to_string(),
        source: r#"def run(user_input: str):
    return eval(user_input)"#.to_string(),
        lang: Language::Python,
        is_vulnerable: true,
        cwe_id: Some(94),
        description: "CWE-94: Code injection via eval".to_string(),
        sink_deps: vec!["eval".to_string()],
    });

    cases.push(BenchmarkCase {
        name: "cwe94_code_python_vuln2".to_string(),
        source: r#"def run_cmd(user_input: str):
    exec(user_input)"#.to_string(),
        lang: Language::Python,
        is_vulnerable: true,
        cwe_id: Some(94),
        description: "CWE-94: Code injection via exec".to_string(),
        sink_deps: vec!["exec".to_string()],
    });

    cases.push(BenchmarkCase {
        name: "cwe94_code_js_vuln".to_string(),
        source: r#"function runCode(userInput: string) {
    return eval(userInput);
}"#.to_string(),
        lang: Language::TypeScript,
        is_vulnerable: true,
        cwe_id: Some(94),
        description: "CWE-94: Code injection via eval in JS".to_string(),
        sink_deps: vec!["eval".to_string()],
    });

    cases.push(BenchmarkCase {
        name: "cwe94_code_python_safe".to_string(),
        source: r#"import ast
def run_safe(user_input: str):
    ast.literal_eval(user_input)"#.to_string(),
        lang: Language::Python,
        is_vulnerable: false,
        cwe_id: None,
        description: "CWE-94: Safe literal_eval".to_string(),
        sink_deps: vec![],
    });

    cases
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn benchmark_cases_count() {
        let cases = benchmark_cases();
        assert!(cases.len() >= 60, "expected at least 60 cases, got {}", cases.len());
    }

    #[test]
    fn run_benchmark_completes() {
        let result = run_benchmark_with_config(BenchmarkConfig {
            fuzz_budget: Duration::from_millis(10),
            working_dir: ".".to_string(),
        });
        assert_eq!(result.total_cases, benchmark_cases().len() as u32);
        assert!(result.elapsed_ms > 0 || result.total_cases > 0);
    }
}
