//! Self-learning taint model inference engine.
//!
//! Instead of hardcoding hundreds of source/sink/sanitizer patterns, this module
//! **infers** them from the code itself. It uses tree-sitter AST analysis to:
//!
//! 1. **Detect sources** — parameters receiving external input (HTTP decorators,
//!    framework entry points, type annotations like `Request`, `Form`, etc.)
//! 2. **Detect sinks** — calls that perform dangerous I/O (SQL, filesystem,
//!    process exec, network, HTML rendering, deserialization)
//! 3. **Detect sanitizers** — functions that restrict value space (validation,
//!    escaping, encoding, type casting)
//! 4. **Learn from imports** — what modules are imported tells us exactly which
//!    APIs and frameworks are in play
//! 5. **Persist and evolve** — learned models are stored in `.wrkr/models.json`,
//!    refined across runs, and shared across projects
//!
//! The hardcoded `default_web_config()` becomes a tiny seed. The engine fills in
//! the rest by reading the actual code — a living, self-evolving analysis config.

use crate::dataflow::{
    MatchRule, SanitizerPattern, SinkPattern, SourcePattern, TaintConfig, TaintKind,
};
use wrkr_parser::Language;
use serde::{Deserialize, Serialize};
use std::collections::{HashMap, HashSet};
use std::path::Path;
use tree_sitter::StreamingIterator;

// ─── Learned model types ───────────────────────────────────────────────────

/// A single learned model entry (source, sink, or sanitizer).
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq, Hash)]
pub struct LearnedEntry {
    pub name: String,
    pub role: Role,
    pub cwes: Vec<u32>,
    pub confidence: Confidence,
    pub evidence: String,
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq, Hash)]
pub enum Role {
    Source,
    Sink,
    Sanitizer,
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq, Hash, PartialOrd, Ord)]
pub enum Confidence {
    Low,
    Medium,
    High,
}

/// The persistent model store: everything wrkr has learned about a project.
#[derive(Debug, Clone, Serialize, Deserialize, Default)]
pub struct LearnedModels {
    pub entries: Vec<LearnedEntry>,
    pub imports_seen: HashSet<String>,
    pub version: u32,
}

// ─── Import-to-behavior knowledge base ─────────────────────────────────────
//
// This is the *only* hardcoded knowledge: a mapping from import module names
// to the behavioral categories they enable. Everything else is inferred.

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum Behavior {
    Sql,
    CommandExec,
    FileIO,
    Network,
    HtmlRender,
    Deserialization,
    Logging,
    Regex,
    Redirect,
    Crypto,
    Xml,
    Template,
}

fn import_behaviors() -> HashMap<&'static str, Vec<(Behavior, &'static [u32])>> {
    let mut m: HashMap<&str, Vec<(Behavior, &[u32])>> = HashMap::new();

    let sql: &[u32] = &[89];
    let cmd: &[u32] = &[78];
    let path_t: &[u32] = &[22];
    let xss: &[u32] = &[79];
    let deser: &[u32] = &[502];
    let log: &[u32] = &[117];
    let redos: &[u32] = &[1333];
    let ssrf: &[u32] = &[918];
    let redir: &[u32] = &[601];
    let code_inj: &[u32] = &[94];
    let xxe: &[u32] = &[611];

    // Python
    m.insert("sqlalchemy", vec![(Behavior::Sql, sql)]);
    m.insert("sqlmodel", vec![(Behavior::Sql, sql)]);
    m.insert("sqlite3", vec![(Behavior::Sql, sql)]);
    m.insert("psycopg2", vec![(Behavior::Sql, sql)]);
    m.insert("mysql", vec![(Behavior::Sql, sql)]);
    m.insert("pymongo", vec![(Behavior::Sql, sql)]);
    m.insert("django.db", vec![(Behavior::Sql, sql)]);
    m.insert("subprocess", vec![(Behavior::CommandExec, cmd)]);
    m.insert("os", vec![(Behavior::CommandExec, cmd), (Behavior::FileIO, path_t)]);
    m.insert("shutil", vec![(Behavior::FileIO, path_t)]);
    m.insert("pathlib", vec![(Behavior::FileIO, path_t)]);
    m.insert("pickle", vec![(Behavior::Deserialization, deser)]);
    m.insert("yaml", vec![(Behavior::Deserialization, deser)]);
    m.insert("marshal", vec![(Behavior::Deserialization, deser)]);
    m.insert("shelve", vec![(Behavior::Deserialization, deser)]);
    m.insert("json", vec![(Behavior::Deserialization, deser)]);
    m.insert("flask", vec![(Behavior::HtmlRender, xss), (Behavior::Redirect, redir)]);
    m.insert("fastapi", vec![(Behavior::HtmlRender, xss), (Behavior::Redirect, redir)]);
    m.insert("starlette", vec![(Behavior::HtmlRender, xss), (Behavior::Redirect, redir)]);
    m.insert("django", vec![(Behavior::HtmlRender, xss), (Behavior::Redirect, redir), (Behavior::Sql, sql)]);
    m.insert("jinja2", vec![(Behavior::Template, xss)]);
    m.insert("mako", vec![(Behavior::Template, xss)]);
    m.insert("requests", vec![(Behavior::Network, ssrf)]);
    m.insert("httpx", vec![(Behavior::Network, ssrf)]);
    m.insert("urllib", vec![(Behavior::Network, ssrf)]);
    m.insert("aiohttp", vec![(Behavior::Network, ssrf)]);
    m.insert("logging", vec![(Behavior::Logging, log)]);
    m.insert("re", vec![(Behavior::Regex, redos)]);
    m.insert("lxml", vec![(Behavior::Xml, xxe)]);
    m.insert("xml.etree", vec![(Behavior::Xml, xxe)]);
    m.insert("defusedxml", vec![]); // safe

    // JavaScript/TypeScript
    m.insert("express", vec![(Behavior::HtmlRender, xss), (Behavior::Redirect, redir)]);
    m.insert("knex", vec![(Behavior::Sql, sql)]);
    m.insert("sequelize", vec![(Behavior::Sql, sql)]);
    m.insert("typeorm", vec![(Behavior::Sql, sql)]);
    m.insert("prisma", vec![(Behavior::Sql, sql)]);
    m.insert("pg", vec![(Behavior::Sql, sql)]);
    m.insert("mysql2", vec![(Behavior::Sql, sql)]);
    m.insert("child_process", vec![(Behavior::CommandExec, cmd)]);
    m.insert("fs", vec![(Behavior::FileIO, path_t)]);
    m.insert("path", vec![(Behavior::FileIO, path_t)]);
    m.insert("axios", vec![(Behavior::Network, ssrf)]);
    m.insert("node-fetch", vec![(Behavior::Network, ssrf)]);
    m.insert("got", vec![(Behavior::Network, ssrf)]);
    m.insert("pino", vec![(Behavior::Logging, log)]);
    m.insert("winston", vec![(Behavior::Logging, log)]);
    m.insert("ejs", vec![(Behavior::Template, xss)]);
    m.insert("handlebars", vec![(Behavior::Template, xss)]);
    m.insert("pug", vec![(Behavior::Template, xss)]);
    m.insert("react", vec![(Behavior::HtmlRender, xss)]);
    m.insert("react-dom", vec![(Behavior::HtmlRender, xss)]);

    // Java
    m.insert("java.sql", vec![(Behavior::Sql, sql)]);
    m.insert("javax.persistence", vec![(Behavior::Sql, sql)]);
    m.insert("org.hibernate", vec![(Behavior::Sql, sql)]);
    m.insert("org.springframework.jdbc", vec![(Behavior::Sql, sql)]);
    m.insert("java.lang.Runtime", vec![(Behavior::CommandExec, cmd)]);
    m.insert("java.lang.ProcessBuilder", vec![(Behavior::CommandExec, cmd)]);
    m.insert("java.io", vec![(Behavior::FileIO, path_t)]);
    m.insert("java.nio", vec![(Behavior::FileIO, path_t)]);
    m.insert("javax.xml", vec![(Behavior::Xml, xxe)]);
    m.insert("org.xml.sax", vec![(Behavior::Xml, xxe)]);
    m.insert("java.io.ObjectInputStream", vec![(Behavior::Deserialization, deser)]);
    m.insert("com.fasterxml.jackson", vec![(Behavior::Deserialization, deser)]);
    m.insert("org.springframework.web", vec![(Behavior::HtmlRender, xss)]);

    // Go
    m.insert("database/sql", vec![(Behavior::Sql, sql)]);
    m.insert("os/exec", vec![(Behavior::CommandExec, cmd)]);
    m.insert("net/http", vec![(Behavior::Network, ssrf), (Behavior::HtmlRender, xss)]);
    m.insert("html/template", vec![(Behavior::Template, xss)]);
    m.insert("text/template", vec![(Behavior::Template, xss)]);
    m.insert("io/ioutil", vec![(Behavior::FileIO, path_t)]);

    // Ruby
    m.insert("activerecord", vec![(Behavior::Sql, sql)]);
    m.insert("sequel", vec![(Behavior::Sql, sql)]);
    m.insert("open3", vec![(Behavior::CommandExec, cmd)]);
    m.insert("erb", vec![(Behavior::Template, xss)]);
    m.insert("net/http", vec![(Behavior::Network, ssrf)]);

    // PHP
    m.insert("PDO", vec![(Behavior::Sql, sql)]);
    m.insert("mysqli", vec![(Behavior::Sql, sql)]);

    // Rust
    m.insert("sqlx", vec![(Behavior::Sql, sql)]);
    m.insert("diesel", vec![(Behavior::Sql, sql)]);
    m.insert("std::process", vec![(Behavior::CommandExec, cmd)]);
    m.insert("tokio::process", vec![(Behavior::CommandExec, cmd)]);
    m.insert("reqwest", vec![(Behavior::Network, ssrf)]);
    m.insert("hyper", vec![(Behavior::Network, ssrf)]);

    // .NET
    m.insert("System.Data", vec![(Behavior::Sql, sql)]);
    m.insert("System.Diagnostics.Process", vec![(Behavior::CommandExec, cmd)]);
    m.insert("System.IO", vec![(Behavior::FileIO, path_t)]);
    m.insert("System.Xml", vec![(Behavior::Xml, xxe)]);
    m.insert("Newtonsoft.Json", vec![(Behavior::Deserialization, deser)]);
    m.insert("System.Runtime.Serialization", vec![(Behavior::Deserialization, deser)]);

    m.insert("eval", vec![(Behavior::CommandExec, code_inj)]);

    m
}

// ─── Behavioral signatures for sink inference ──────────────────────────────

struct SinkSignature {
    name_patterns: &'static [&'static str],
    behavior: Behavior,
    cwes: &'static [u32],
}

const SINK_SIGNATURES: &[SinkSignature] = &[
    SinkSignature { name_patterns: &["execute", "exec", "query", "raw", "run_sql", "raw_sql", "executemany", "cursor"], behavior: Behavior::Sql, cwes: &[89] },
    SinkSignature { name_patterns: &["system", "exec", "popen", "spawn", "fork", "execv", "execve", "execl", "check_output", "check_call", "run", "Popen", "Command"], behavior: Behavior::CommandExec, cwes: &[78] },
    SinkSignature { name_patterns: &["open", "read", "write", "readFile", "writeFile", "readdir", "unlink", "rename", "mkdir", "rmdir", "send_file", "send_from_directory", "FileResponse", "ServeFile"], behavior: Behavior::FileIO, cwes: &[22] },
    SinkSignature { name_patterns: &["innerHTML", "dangerouslySetInnerHTML", "document.write", "render_template_string", "mark_safe", "SafeString", "Markup", "html_safe", "HTMLResponse", "insertAdjacentHTML", "template.HTML"], behavior: Behavior::HtmlRender, cwes: &[79] },
    SinkSignature { name_patterns: &["loads", "load", "unsafe_load", "readObject", "unserialize", "BinaryFormatter", "XMLDecoder", "Marshal.load", "YAML.load", "pickle.loads", "json.loads"], behavior: Behavior::Deserialization, cwes: &[502] },
    SinkSignature { name_patterns: &["get", "post", "put", "patch", "delete", "fetch", "urlopen", "urlretrieve", "request", "head", "options"], behavior: Behavior::Network, cwes: &[918] },
    SinkSignature { name_patterns: &["info", "warning", "error", "debug", "critical", "log", "warn"], behavior: Behavior::Logging, cwes: &[117] },
    SinkSignature { name_patterns: &["match", "search", "compile", "fullmatch", "findall", "sub", "split"], behavior: Behavior::Regex, cwes: &[1333] },
    SinkSignature { name_patterns: &["redirect", "RedirectResponse", "HttpResponseRedirect"], behavior: Behavior::Redirect, cwes: &[601] },
    SinkSignature { name_patterns: &["eval", "exec", "compile", "getattr", "Function"], behavior: Behavior::CommandExec, cwes: &[94] },
    SinkSignature { name_patterns: &["parse", "SAXParser", "XMLReader", "DocumentBuilder"], behavior: Behavior::Xml, cwes: &[611] },
];

// ─── Sanitizer name patterns ───────────────────────────────────────────────

struct SanitizerSignature {
    name_patterns: &'static [&'static str],
    cwes: &'static [u32],
}

const SANITIZER_SIGNATURES: &[SanitizerSignature] = &[
    SanitizerSignature { name_patterns: &["escape", "html_escape", "markupsafe", "cgi.escape", "htmlspecialchars", "htmlentities", "encodeURIComponent", "DOMPurify", "sanitize_html", "strip_tags", "bleach"], cwes: &[79] },
    SanitizerSignature { name_patterns: &["parameterize", "quote", "escape_string", "mysql_real_escape_string", "pg_escape_string", "addslashes", "prepared", "placeholder"], cwes: &[89] },
    SanitizerSignature { name_patterns: &["shlex.quote", "shlex.split", "escapeshellarg", "escapeshellcmd"], cwes: &[78] },
    SanitizerSignature { name_patterns: &["basename", "realpath", "normalize", "resolve", "secure_filename", "abspath"], cwes: &[22] },
    SanitizerSignature { name_patterns: &["re.escape", "regex_escape"], cwes: &[1333] },
    SanitizerSignature { name_patterns: &["validate", "clean", "sanitize", "verify", "check", "is_valid", "assert_valid"], cwes: &[89, 79, 78, 22] },
    SanitizerSignature { name_patterns: &["int", "parseInt", "Integer.parseInt", "float", "parseFloat", "bool", "Number", "to_i", "to_f", "atoi", "strtol"], cwes: &[89, 78, 79, 22, 1333] },
];

// ─── Source decorator / annotation patterns ────────────────────────────────

const HTTP_DECORATORS: &[&str] = &[
    "app.get", "app.post", "app.put", "app.delete", "app.patch",
    "app.route", "router.get", "router.post", "router.put", "router.delete",
    "@app.get", "@app.post", "@app.put", "@app.delete", "@app.patch",
    "@app.route", "@router.get", "@router.post", "@router.put", "@router.delete",
    "RequestMapping", "GetMapping", "PostMapping", "PutMapping", "DeleteMapping",
    "api_view", "action",
];

const SOURCE_TYPE_NAMES: &[&str] = &[
    "Request", "HttpRequest", "HttpServletRequest", "WebRequest",
    "Form", "Body", "Query", "Params", "Headers", "Cookies",
    "MultipartFile", "UploadFile", "FileUpload",
    "JsonBody", "FormData",
];

// ─── Core inference engine ─────────────────────────────────────────────────

/// Scan source code and infer taint model entries from its structure.
pub fn infer_from_source(
    source: &str,
    lang: Language,
    file_path: &str,
) -> Vec<LearnedEntry> {
    let mut entries = Vec::new();

    let imports = extract_imports(source, lang);
    let active_behaviors = resolve_behaviors(&imports);
    let call_targets = extract_call_targets(source, lang);
    let function_params = extract_function_params(source, lang);
    let decorators = extract_decorators(source, lang);

    // Phase 1: Infer sources from decorators and parameter names/types
    infer_sources(&function_params, &decorators, &active_behaviors, &mut entries);

    // Phase 2: Infer sinks — only emit sinks for behaviors active in this file
    infer_sinks(&call_targets, &active_behaviors, file_path, &mut entries);

    // Phase 3: Infer sanitizers from call targets
    infer_sanitizers(&call_targets, &mut entries);

    entries
}

/// Scan all files in a project graph and build a comprehensive inferred model.
pub fn infer_from_graph(
    graph: &wrkr_core::Graph,
    root: &Path,
) -> LearnedModels {
    let mut all_entries: Vec<LearnedEntry> = Vec::new();
    let mut all_imports: HashSet<String> = HashSet::new();

    for sym in graph.all_symbols() {
        if !matches!(sym.kind, wrkr_core::Kind::Function | wrkr_core::Kind::Method) {
            continue;
        }
        let file_path = graph.file_path(sym.file_id).unwrap_or_default();
        let lang = match Language::from_path(Path::new(&file_path)) {
            Some(l) => l,
            None => continue,
        };
        let source = sym.source();
        if source.is_empty() { continue; }

        // Get full file source for import analysis
        let full_path = root.join(&file_path);
        let file_source = std::fs::read_to_string(&full_path).unwrap_or_default();
        let imports = extract_imports(&file_source, lang);
        all_imports.extend(imports.iter().cloned());

        let entries = infer_from_source(&source, lang, &file_path);
        all_entries.extend(entries);
    }

    // Also do file-level import-driven inference for files that may not have
    // individual symbols analyzed yet
    for (_fid, file_path) in graph.files_snapshot() {
        let lang = match Language::from_path(Path::new(&file_path)) {
            Some(l) => l,
            None => continue,
        };
        let full_path = root.join(&file_path);
        let file_source = std::fs::read_to_string(&full_path).unwrap_or_default();
        if file_source.is_empty() { continue; }

        let imports = extract_imports(&file_source, lang);
        all_imports.extend(imports.iter().cloned());

        let entries = infer_from_source(&file_source, lang, &file_path);
        all_entries.extend(entries);
    }

    dedup_entries(&mut all_entries);

    LearnedModels {
        entries: all_entries,
        imports_seen: all_imports,
        version: 1,
    }
}

/// Merge inferred models into a TaintConfig, adding only entries not already present.
pub fn merge_inferred(base: TaintConfig, models: &LearnedModels) -> TaintConfig {
    let mut config = base;

    let existing_sources: HashSet<String> = config.sources.iter().filter_map(|s| match &s.match_rule {
        MatchRule::ParamName(n) => Some(n.clone()),
        MatchRule::FunctionName(n) => Some(n.clone()),
        _ => None,
    }).collect();

    let existing_sinks: HashSet<String> = config.sinks.iter().filter_map(|s| match &s.match_rule {
        MatchRule::FunctionName(n) => Some(n.clone()),
        MatchRule::ModuleFunction { module, function } => Some(format!("{}.{}", module, function)),
        _ => None,
    }).collect();

    let existing_sanitizers: HashSet<String> = config.sanitizers.iter().filter_map(|s| match &s.match_rule {
        MatchRule::FunctionName(n) => Some(n.clone()),
        _ => None,
    }).collect();

    for entry in &models.entries {
        match entry.role {
            Role::Source => {
                if !existing_sources.contains(&entry.name) {
                    config.sources.push(SourcePattern {
                        kind: TaintKind::UserInput,
                        cwes: entry.cwes.clone(),
                        match_rule: MatchRule::ParamName(entry.name.clone()),
                    });
                }
            }
            Role::Sink => {
                if !existing_sinks.contains(&entry.name) {
                    if entry.name.contains('.') {
                        let parts: Vec<&str> = entry.name.splitn(2, '.').collect();
                        if parts.len() == 2 {
                            config.sinks.push(SinkPattern {
                                cwes: entry.cwes.clone(),
                                match_rule: MatchRule::ModuleFunction {
                                    module: parts[0].to_string(),
                                    function: parts[1].to_string(),
                                },
                                dangerous_arg_positions: vec![0],
                            });
                        }
                    } else {
                        config.sinks.push(SinkPattern {
                            cwes: entry.cwes.clone(),
                            match_rule: MatchRule::FunctionName(entry.name.clone()),
                            dangerous_arg_positions: vec![0],
                        });
                    }
                }
            }
            Role::Sanitizer => {
                if !existing_sanitizers.contains(&entry.name) {
                    config.sanitizers.push(SanitizerPattern {
                        sanitizes_cwes: entry.cwes.clone(),
                        match_rule: MatchRule::FunctionName(entry.name.clone()),
                    });
                }
            }
        }
    }

    config
}

// ─── Persistence ───────────────────────────────────────────────────────────

const MODEL_FILE: &str = ".wrkr/models.json";

/// Load previously learned models from disk.
pub fn load_models(project_root: &Path) -> Option<LearnedModels> {
    let path = project_root.join(MODEL_FILE);
    let content = std::fs::read_to_string(&path).ok()?;
    serde_json::from_str(&content).ok()
}

/// Persist learned models to disk, merging with any existing models.
pub fn save_models(project_root: &Path, models: &LearnedModels) -> std::io::Result<()> {
    let dir = project_root.join(".wrkr");
    std::fs::create_dir_all(&dir)?;
    let path = project_root.join(MODEL_FILE);

    let merged = if let Some(existing) = load_models(project_root) {
        merge_models(existing, models.clone())
    } else {
        models.clone()
    };

    let json = serde_json::to_string_pretty(&merged)
        .map_err(|e| std::io::Error::new(std::io::ErrorKind::Other, e))?;
    std::fs::write(&path, json)
}

fn merge_models(mut existing: LearnedModels, new: LearnedModels) -> LearnedModels {
    let existing_set: HashSet<(String, Role)> = existing.entries.iter()
        .map(|e| (e.name.clone(), e.role))
        .collect();

    for entry in new.entries {
        let key = (entry.name.clone(), entry.role);
        if !existing_set.contains(&key) {
            existing.entries.push(entry);
        }
    }

    existing.imports_seen.extend(new.imports_seen);
    existing.version = existing.version.max(new.version) + 1;
    existing
}

// ─── The main entry point: build a complete config from code ───────────────

/// Build a TaintConfig that starts with a minimal seed and grows it using
/// inference from the actual codebase. This is the 2026 replacement for
/// `default_web_config()`.
///
/// Flow: seed → infer from graph → load persisted → merge all → save
pub fn build_adaptive_config(
    graph: &wrkr_core::Graph,
    project_root: &Path,
) -> TaintConfig {
    let seed = seed_config();
    let inferred = infer_from_graph(graph, project_root);

    let persisted = load_models(project_root).unwrap_or_default();

    let combined = merge_models(persisted, inferred.clone());
    let config = merge_inferred(seed, &combined);

    // Load user overrides from .wrkr-rules.toml
    let config = crate::rules::load_taint_config_with_base(project_root, config);

    if let Err(e) = save_models(project_root, &inferred) {
        tracing::warn!(err = %e, "failed to save learned models");
    }

    tracing::info!(
        sources = config.sources.len(),
        sinks = config.sinks.len(),
        sanitizers = config.sanitizers.len(),
        learned = combined.entries.len(),
        "adaptive taint config built"
    );

    config
}

/// Minimal seed config — the irreducible core that every web app needs.
/// Just 8 source patterns and 6 sinks. Everything else is inferred.
fn seed_config() -> TaintConfig {
    let all_cwes = vec![89, 78, 79, 22, 94, 117, 502, 918, 1333, 601, 611];

    TaintConfig {
        sources: vec![
            SourcePattern { kind: TaintKind::UserInput, cwes: all_cwes.clone(), match_rule: MatchRule::ParamName("req".to_string()) },
            SourcePattern { kind: TaintKind::UserInput, cwes: all_cwes.clone(), match_rule: MatchRule::ParamName("request".to_string()) },
            SourcePattern { kind: TaintKind::UserInput, cwes: all_cwes.clone(), match_rule: MatchRule::ParamName("input".to_string()) },
            SourcePattern { kind: TaintKind::UserInput, cwes: all_cwes.clone(), match_rule: MatchRule::ParamName("body".to_string()) },
            SourcePattern { kind: TaintKind::UserInput, cwes: all_cwes.clone(), match_rule: MatchRule::ParamName("query".to_string()) },
            SourcePattern { kind: TaintKind::UserInput, cwes: all_cwes.clone(), match_rule: MatchRule::ParamName("params".to_string()) },
            SourcePattern { kind: TaintKind::UserInput, cwes: all_cwes.clone(), match_rule: MatchRule::ParamName("data".to_string()) },
            SourcePattern { kind: TaintKind::Environment, cwes: vec![78], match_rule: MatchRule::FunctionName("getenv".to_string()) },
        ],
        sinks: vec![
            SinkPattern { cwes: vec![89], match_rule: MatchRule::FunctionName("execute".to_string()), dangerous_arg_positions: vec![0] },
            SinkPattern { cwes: vec![78], match_rule: MatchRule::FunctionName("system".to_string()), dangerous_arg_positions: vec![0] },
            SinkPattern { cwes: vec![79], match_rule: MatchRule::FunctionName("innerHTML".to_string()), dangerous_arg_positions: vec![0] },
            SinkPattern { cwes: vec![22], match_rule: MatchRule::FunctionName("open".to_string()), dangerous_arg_positions: vec![0] },
            SinkPattern { cwes: vec![78], match_rule: MatchRule::FunctionName("eval".to_string()), dangerous_arg_positions: vec![0] },
            SinkPattern { cwes: vec![78], match_rule: MatchRule::FunctionName("exec".to_string()), dangerous_arg_positions: vec![0] },
        ],
        sanitizers: vec![
            SanitizerPattern { sanitizes_cwes: vec![89], match_rule: MatchRule::FunctionName("parameterize".to_string()) },
            SanitizerPattern { sanitizes_cwes: vec![79], match_rule: MatchRule::FunctionName("escape".to_string()) },
            SanitizerPattern { sanitizes_cwes: vec![89, 79], match_rule: MatchRule::FunctionName("validate".to_string()) },
        ],
        propagators: vec![],
    }
}

// ─── AST extraction helpers ────────────────────────────────────────────────

fn extract_imports(source: &str, lang: Language) -> Vec<String> {
    let mut parser = tree_sitter::Parser::new();
    if parser.set_language(&lang.grammar()).is_err() { return vec![]; }
    let tree = match parser.parse(source.as_bytes(), None) {
        Some(t) => t,
        None => return vec![],
    };

    let mut imports = Vec::new();
    let mut cursor = tree.root_node().walk();
    collect_imports(&mut cursor, source, lang, &mut imports);
    imports
}

fn collect_imports(
    cursor: &mut tree_sitter::TreeCursor,
    source: &str,
    lang: Language,
    imports: &mut Vec<String>,
) {
    loop {
        let node = cursor.node();
        let kind = node.kind();

        match lang {
            Language::Python => {
                if kind == "import_statement" || kind == "import_from_statement" {
                    // Extract the module name from `import X` or `from X import Y`
                    for i in 0..node.child_count() as u32 {
                        if let Some(child) = node.child(i) {
                            if child.kind() == "dotted_name" || child.kind() == "identifier" {
                                let text = &source[child.byte_range()];
                                imports.push(text.to_string());
                                // Also push prefix segments: "sqlalchemy.orm" → "sqlalchemy"
                                for (idx, _) in text.match_indices('.') {
                                    imports.push(text[..idx].to_string());
                                }
                            }
                        }
                    }
                }
            }
            Language::TypeScript | Language::Tsx => {
                if kind == "import_statement" {
                    if let Some(src) = node.child_by_field_name("source") {
                        let text = &source[src.byte_range()];
                        let cleaned = text.trim_matches(|c| c == '\'' || c == '"');
                        imports.push(cleaned.to_string());
                    }
                }
            }
            Language::Java | Language::Kotlin | Language::Scala => {
                if kind == "import_declaration" {
                    let text = &source[node.byte_range()];
                    let cleaned = text.trim_start_matches("import ")
                        .trim_end_matches(';')
                        .trim();
                    imports.push(cleaned.to_string());
                    for (idx, _) in cleaned.match_indices('.') {
                        imports.push(cleaned[..idx].to_string());
                    }
                }
            }
            Language::Go => {
                if kind == "import_spec" {
                    let text = &source[node.byte_range()];
                    let cleaned = text.trim_matches('"');
                    imports.push(cleaned.to_string());
                }
            }
            Language::Rust => {
                if kind == "use_declaration" {
                    let text = &source[node.byte_range()];
                    let cleaned = text.trim_start_matches("use ")
                        .trim_end_matches(';')
                        .trim();
                    imports.push(cleaned.to_string());
                    if let Some(idx) = cleaned.find("::") {
                        imports.push(cleaned[..idx].to_string());
                    }
                }
            }
            Language::Php => {
                if kind == "use_declaration" || kind == "namespace_use_declaration" {
                    let text = &source[node.byte_range()];
                    imports.push(text.to_string());
                }
            }
            Language::Ruby => {
                if kind == "call" {
                    let text = &source[node.byte_range()];
                    if text.starts_with("require") {
                        let cleaned = text.trim_start_matches("require")
                            .trim()
                            .trim_matches(|c| c == '\'' || c == '"' || c == '(' || c == ')');
                        imports.push(cleaned.to_string());
                    }
                }
            }
            _ => {}
        }

        if cursor.goto_first_child() {
            collect_imports(cursor, source, lang, imports);
            cursor.goto_parent();
        }

        if !cursor.goto_next_sibling() {
            break;
        }
    }
}

fn resolve_behaviors(imports: &[String]) -> HashMap<Behavior, Vec<u32>> {
    let kb = import_behaviors();
    let mut active: HashMap<Behavior, Vec<u32>> = HashMap::new();

    for imp in imports {
        let imp_lower = imp.to_lowercase();
        for (module, behaviors) in &kb {
            let mod_lower = module.to_lowercase();
            if imp_lower == mod_lower
                || imp_lower.starts_with(&format!("{}.", mod_lower))
                || imp_lower.starts_with(&format!("{}/", mod_lower))
                || imp_lower.contains(&mod_lower)
            {
                for (behavior, cwes) in behaviors {
                    let entry = active.entry(*behavior).or_default();
                    for cwe in *cwes {
                        if !entry.contains(cwe) {
                            entry.push(*cwe);
                        }
                    }
                }
            }
        }
    }

    active
}

fn extract_call_targets(source: &str, lang: Language) -> Vec<String> {
    let mut parser = tree_sitter::Parser::new();
    if parser.set_language(&lang.grammar()).is_err() { return vec![]; }
    let tree = match parser.parse(source.as_bytes(), None) {
        Some(t) => t,
        None => return vec![],
    };

    let query_src = match lang {
        Language::Python => "(call function: (_) @fn)",
        Language::TypeScript | Language::Tsx => "(call_expression function: (_) @fn)",
        Language::Java | Language::Kotlin | Language::Scala => "(method_invocation name: (identifier) @fn)",
        Language::Go => "(call_expression function: (_) @fn)",
        Language::Rust => "(call_expression function: (_) @fn)",
        Language::Ruby => "(call method: (_) @fn)",
        Language::Php => "(function_call_expression function: (_) @fn)",
        Language::C | Language::Cpp => "(call_expression function: (_) @fn)",
        _ => return vec![],
    };

    let query = match tree_sitter::Query::new(&lang.grammar(), query_src) {
        Ok(q) => q,
        Err(_) => return vec![],
    };

    let fn_idx = match query.capture_index_for_name("fn") {
        Some(i) => i,
        None => return vec![],
    };

    let mut cursor = tree_sitter::QueryCursor::new();
    let mut matches = cursor.matches(&query, tree.root_node(), source.as_bytes());
    let mut targets = Vec::new();
    let mut seen = HashSet::new();

    while let Some(m) = matches.next() {
        for cap in m.captures {
            if cap.index == fn_idx {
                let text = &source[cap.node.byte_range()];
                if seen.insert(text.to_string()) {
                    targets.push(text.to_string());
                }
            }
        }
    }

    targets
}

#[derive(Debug)]
struct FnParam {
    fn_name: String,
    param_name: String,
    type_annotation: Option<String>,
    has_http_decorator: bool,
}

fn extract_function_params(source: &str, lang: Language) -> Vec<FnParam> {
    let mut parser = tree_sitter::Parser::new();
    if parser.set_language(&lang.grammar()).is_err() { return vec![]; }
    let tree = match parser.parse(source.as_bytes(), None) {
        Some(t) => t,
        None => return vec![],
    };

    let mut params = Vec::new();
    let mut cursor = tree.root_node().walk();
    collect_fn_params(&mut cursor, source, lang, &mut params);
    params
}

fn collect_fn_params(
    cursor: &mut tree_sitter::TreeCursor,
    source: &str,
    lang: Language,
    params: &mut Vec<FnParam>,
) {
    loop {
        let node = cursor.node();
        let kind = node.kind();

        let is_fn = matches!(
            (lang, kind),
            (Language::Python, "function_definition")
            | (Language::Python, "decorated_definition")
            | (Language::TypeScript | Language::Tsx, "function_declaration")
            | (Language::TypeScript | Language::Tsx, "method_definition")
            | (Language::Java, "method_declaration")
            | (Language::Go, "function_declaration")
            | (Language::Go, "method_declaration")
            | (Language::Rust, "function_item")
            | (Language::Ruby, "method")
            | (Language::Php, "function_definition")
            | (Language::Php, "method_declaration")
            | (Language::C | Language::Cpp, "function_definition")
            | (Language::Kotlin, "function_declaration")
            | (Language::Swift, "function_declaration")
            | (Language::Scala, "function_definition")
        );

        if is_fn {
            extract_params_from_fn(node, source, lang, params);
        }

        if cursor.goto_first_child() {
            collect_fn_params(cursor, source, lang, params);
            cursor.goto_parent();
        }

        if !cursor.goto_next_sibling() {
            break;
        }
    }
}

fn extract_params_from_fn(
    node: tree_sitter::Node,
    source: &str,
    lang: Language,
    params: &mut Vec<FnParam>,
) {
    let fn_node = if node.kind() == "decorated_definition" {
        node.child_by_field_name("definition").unwrap_or(node)
    } else {
        node
    };

    let fn_name = fn_node.child_by_field_name("name")
        .map(|n| source[n.byte_range()].to_string())
        .unwrap_or_default();

    // Check for HTTP decorators
    let has_http_decorator = if node.kind() == "decorated_definition" {
        let text = &source[node.byte_range()];
        HTTP_DECORATORS.iter().any(|d| text.contains(d))
    } else {
        false
    };

    // Find parameters node
    let params_node = fn_node.child_by_field_name("parameters")
        .or_else(|| {
            for i in 0..fn_node.child_count() as u32 {
                if let Some(child) = fn_node.child(i) {
                    if child.kind() == "parameters" || child.kind() == "formal_parameters"
                        || child.kind() == "parameter_list"
                    {
                        return Some(child);
                    }
                }
            }
            None
        });

    if let Some(pn) = params_node {
        for i in 0..pn.child_count() as u32 {
            if let Some(param) = pn.child(i) {
                let pk = param.kind();
                if pk == "," || pk == "(" || pk == ")" { continue; }

                let (pname, ptype) = extract_param_name_type(param, source, lang);
                if pname.is_empty() || pname == "self" || pname == "cls" { continue; }

                params.push(FnParam {
                    fn_name: fn_name.clone(),
                    param_name: pname,
                    type_annotation: ptype,
                    has_http_decorator,
                });
            }
        }
    }
}

fn extract_param_name_type(
    node: tree_sitter::Node,
    source: &str,
    _lang: Language,
) -> (String, Option<String>) {
    let kind = node.kind();

    match kind {
        "identifier" => (source[node.byte_range()].to_string(), None),
        "typed_parameter" | "typed_default_parameter" => {
            let name = node.child_by_field_name("name")
                .or_else(|| node.child(0))
                .map(|n| source[n.byte_range()].to_string())
                .unwrap_or_default();
            let ty = node.child_by_field_name("type")
                .map(|n| source[n.byte_range()].to_string());
            (name, ty)
        }
        "required_parameter" | "optional_parameter" => {
            let name = node.child_by_field_name("pattern")
                .or_else(|| node.child(0))
                .map(|n| source[n.byte_range()].to_string())
                .unwrap_or_default();
            let ty = node.child_by_field_name("type")
                .map(|n| source[n.byte_range()].to_string());
            (name, ty)
        }
        "formal_parameter" => {
            let name_node = node.child_by_field_name("name")
                .or_else(|| {
                    for i in (0..node.child_count() as u32).rev() {
                        if let Some(c) = node.child(i) {
                            if c.kind() == "identifier" { return Some(c); }
                        }
                    }
                    None
                });
            let name = name_node.map(|n| source[n.byte_range()].to_string()).unwrap_or_default();
            let ty = node.child_by_field_name("type")
                .or_else(|| node.child(0).filter(|c| c.kind() != "identifier"))
                .map(|n| source[n.byte_range()].to_string());
            (name, ty)
        }
        "default_parameter" => {
            let name = node.child_by_field_name("name")
                .or_else(|| node.child(0))
                .map(|n| source[n.byte_range()].to_string())
                .unwrap_or_default();
            (name, None)
        }
        _ => {
            // Fallback: try to get any identifier child
            let text = source[node.byte_range()].to_string();
            let first_word = text.split_whitespace().next().unwrap_or("").to_string();
            (first_word, None)
        }
    }
}

fn extract_decorators(source: &str, lang: Language) -> HashMap<String, Vec<String>> {
    let mut result: HashMap<String, Vec<String>> = HashMap::new();

    if lang != Language::Python { return result; }

    let mut parser = tree_sitter::Parser::new();
    if parser.set_language(&lang.grammar()).is_err() { return result; }
    let tree = match parser.parse(source.as_bytes(), None) {
        Some(t) => t,
        None => return result,
    };

    let mut cursor = tree.root_node().walk();
    collect_decorators(&mut cursor, source, &mut result);
    result
}

fn collect_decorators(
    cursor: &mut tree_sitter::TreeCursor,
    source: &str,
    result: &mut HashMap<String, Vec<String>>,
) {
    loop {
        let node = cursor.node();
        if node.kind() == "decorated_definition" {
            let fn_name = node.child_by_field_name("definition")
                .and_then(|d| d.child_by_field_name("name"))
                .map(|n| source[n.byte_range()].to_string());

            if let Some(name) = fn_name {
                let mut decorators = Vec::new();
                for i in 0..node.child_count() as u32 {
                    if let Some(child) = node.child(i) {
                        if child.kind() == "decorator" {
                            decorators.push(source[child.byte_range()].to_string());
                        }
                    }
                }
                result.insert(name, decorators);
            }
        }

        if cursor.goto_first_child() {
            collect_decorators(cursor, source, result);
            cursor.goto_parent();
        }

        if !cursor.goto_next_sibling() {
            break;
        }
    }
}

// ─── Inference logic ───────────────────────────────────────────────────────

fn infer_sources(
    fn_params: &[FnParam],
    decorators: &HashMap<String, Vec<String>>,
    active_behaviors: &HashMap<Behavior, Vec<u32>>,
    entries: &mut Vec<LearnedEntry>,
) {
    let all_cwes: Vec<u32> = vec![89, 78, 79, 22, 94, 117, 502, 918, 1333, 601];

    for param in fn_params {
        let mut is_source = false;
        let mut evidence = String::new();
        let mut confidence = Confidence::Low;

        // Rule 1: Parameter in an HTTP-decorated function → source
        if param.has_http_decorator {
            is_source = true;
            evidence = format!("param '{}' in HTTP handler '{}'", param.param_name, param.fn_name);
            confidence = Confidence::High;
        }

        // Rule 2: Decorator present on function
        if let Some(decs) = decorators.get(&param.fn_name) {
            for dec in decs {
                if HTTP_DECORATORS.iter().any(|d| dec.contains(d)) {
                    is_source = true;
                    evidence = format!("param '{}' in decorated handler '{}'", param.param_name, param.fn_name);
                    confidence = Confidence::High;
                }
            }
        }

        // Rule 3: Type annotation matches known source types
        if let Some(ref ty) = param.type_annotation {
            if SOURCE_TYPE_NAMES.iter().any(|t| ty.contains(t)) {
                is_source = true;
                evidence = format!("param '{}' has type '{}'", param.param_name, ty);
                confidence = Confidence::High;
            }
        }

        // Rule 4: Active web behaviors + common param name patterns
        if !active_behaviors.is_empty() && !is_source {
            let lower = param.param_name.to_lowercase();
            if is_likely_user_input_name(&lower) {
                is_source = true;
                evidence = format!("param '{}' name matches input pattern in web context", param.param_name);
                confidence = Confidence::Medium;
            }
        }

        if is_source {
            entries.push(LearnedEntry {
                name: param.param_name.clone(),
                role: Role::Source,
                cwes: all_cwes.clone(),
                confidence,
                evidence,
            });
        }
    }
}

fn is_likely_user_input_name(name: &str) -> bool {
    const PATTERNS: &[&str] = &[
        "email", "password", "username", "name", "query", "search", "filter",
        "sort", "order", "url", "path", "file", "cmd", "command", "sql",
        "template", "content", "title", "description", "comment", "text",
        "token", "id", "page", "limit", "offset", "host", "ip", "address",
        "header", "cookie", "payload", "data", "body", "input", "value",
        "message", "note", "action", "pattern", "expression", "format",
        "redirect", "callback", "next", "return_url",
    ];
    PATTERNS.iter().any(|p| name.contains(p))
}

fn infer_sinks(
    call_targets: &[String],
    active_behaviors: &HashMap<Behavior, Vec<u32>>,
    _file_path: &str,
    entries: &mut Vec<LearnedEntry>,
) {
    for target in call_targets {
        let target_clean = target.trim();
        // Extract the final method name (after last `.`)
        let method_name = target_clean.rsplit('.').next().unwrap_or(target_clean);

        for sig in SINK_SIGNATURES {
            if !sig.name_patterns.iter().any(|p| {
                method_name == *p || target_clean.ends_with(p)
            }) {
                continue;
            }

            // Only emit if the behavior is active (import detected) OR if
            // the confidence is high enough (exact name match)
            let behavior_active = active_behaviors.contains_key(&sig.behavior);
            let exact_match = sig.name_patterns.iter().any(|p| method_name == *p);

            if behavior_active || exact_match {
                let cwes = if behavior_active {
                    active_behaviors.get(&sig.behavior)
                        .cloned()
                        .unwrap_or_else(|| sig.cwes.to_vec())
                } else {
                    sig.cwes.to_vec()
                };

                let confidence = if behavior_active && exact_match {
                    Confidence::High
                } else if behavior_active || exact_match {
                    Confidence::Medium
                } else {
                    Confidence::Low
                };

                entries.push(LearnedEntry {
                    name: target_clean.to_string(),
                    role: Role::Sink,
                    cwes,
                    confidence,
                    evidence: format!("call to '{}' matches {:?} sink pattern", target_clean, sig.behavior),
                });
            }
        }
    }
}

fn infer_sanitizers(
    call_targets: &[String],
    entries: &mut Vec<LearnedEntry>,
) {
    for target in call_targets {
        let target_clean = target.trim();
        let method_name = target_clean.rsplit('.').next().unwrap_or(target_clean);

        for sig in SANITIZER_SIGNATURES {
            if sig.name_patterns.iter().any(|p| {
                method_name == *p
                    || target_clean == *p
                    || target_clean.ends_with(&format!(".{}", p))
            }) {
                entries.push(LearnedEntry {
                    name: target_clean.to_string(),
                    role: Role::Sanitizer,
                    cwes: sig.cwes.to_vec(),
                    confidence: Confidence::High,
                    evidence: format!("call to '{}' matches sanitizer pattern", target_clean),
                });
            }
        }
    }
}

fn dedup_entries(entries: &mut Vec<LearnedEntry>) {
    let mut seen: HashSet<(String, Role)> = HashSet::new();
    entries.retain(|e| seen.insert((e.name.clone(), e.role)));
}

// ─── Tests ─────────────────────────────────────────────────────────────────

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn infer_python_flask_sources() {
        let source = r#"
from flask import Flask, request
import sqlite3

app = Flask(__name__)

@app.get("/users")
def get_users(query: str, page: int):
    db = sqlite3.connect("test.db")
    cursor = db.cursor()
    cursor.execute(f"SELECT * FROM users WHERE name = '{query}'")
    return cursor.fetchall()
"#;
        let entries = infer_from_source(source, Language::Python, "app.py");

        let sources: Vec<_> = entries.iter().filter(|e| e.role == Role::Source).collect();
        assert!(!sources.is_empty(), "should infer sources from decorated params: {:?}", entries);

        let sinks: Vec<_> = entries.iter().filter(|e| e.role == Role::Sink).collect();
        assert!(!sinks.is_empty(), "should infer sinks from call targets: {:?}", entries);
        assert!(sinks.iter().any(|s| s.name.contains("execute")),
            "should detect 'execute' as SQL sink");
    }

    #[test]
    fn infer_python_subprocess_sink() {
        let source = r#"
import subprocess

def run_command(cmd):
    subprocess.run(cmd, shell=True)
    subprocess.Popen(cmd)
    result = subprocess.check_output(cmd)
"#;
        let entries = infer_from_source(source, Language::Python, "util.py");

        let sinks: Vec<_> = entries.iter().filter(|e| e.role == Role::Sink).collect();
        assert!(sinks.iter().any(|s| s.cwes.contains(&78)),
            "should detect command execution sinks: {:?}", sinks);
    }

    #[test]
    fn infer_express_sources_and_sinks() {
        let source = r#"
import express from 'express';
import { Pool } from 'pg';

const app = express();

app.get('/search', (req, res) => {
    const query = req.query.q;
    const result = pool.query(`SELECT * FROM items WHERE name = '${query}'`);
    res.send(result);
});
"#;
        let entries = infer_from_source(source, Language::TypeScript, "server.ts");

        let sinks: Vec<_> = entries.iter().filter(|e| e.role == Role::Sink).collect();
        assert!(!sinks.is_empty(), "should detect sinks in Express app: {:?}", sinks);
    }

    #[test]
    fn infer_sanitizers_detected() {
        let source = r#"
from markupsafe import escape
import bleach
import shlex

def safe_render(user_input):
    clean = bleach.clean(user_input)
    escaped = escape(clean)
    safe_cmd = shlex.quote(user_input)
    validated = int(user_input)
"#;
        let entries = infer_from_source(source, Language::Python, "safe.py");

        let sanitizers: Vec<_> = entries.iter().filter(|e| e.role == Role::Sanitizer).collect();
        assert!(sanitizers.len() >= 2, "should detect multiple sanitizers: {:?}", sanitizers);
    }

    #[test]
    fn import_resolution_activates_behaviors() {
        let imports = vec![
            "sqlalchemy".to_string(),
            "subprocess".to_string(),
            "logging".to_string(),
        ];
        let behaviors = resolve_behaviors(&imports);

        assert!(behaviors.contains_key(&Behavior::Sql), "sqlalchemy → SQL behavior");
        assert!(behaviors.contains_key(&Behavior::CommandExec), "subprocess → CommandExec behavior");
        assert!(behaviors.contains_key(&Behavior::Logging), "logging → Logging behavior");
    }

    #[test]
    fn seed_config_is_minimal() {
        let seed = seed_config();
        assert!(seed.sources.len() <= 10, "seed should be minimal, got {}", seed.sources.len());
        assert!(seed.sinks.len() <= 10, "seed should be minimal, got {}", seed.sinks.len());
        assert!(seed.sanitizers.len() <= 5, "seed should be minimal, got {}", seed.sanitizers.len());
    }

    #[test]
    fn merge_inferred_adds_new_entries() {
        let seed = seed_config();
        let original_sinks = seed.sinks.len();

        let models = LearnedModels {
            entries: vec![
                LearnedEntry {
                    name: "cursor.execute".to_string(),
                    role: Role::Sink,
                    cwes: vec![89],
                    confidence: Confidence::High,
                    evidence: "inferred from sqlite3 import".to_string(),
                },
                LearnedEntry {
                    name: "my_custom_param".to_string(),
                    role: Role::Source,
                    cwes: vec![89, 79],
                    confidence: Confidence::Medium,
                    evidence: "param in HTTP handler".to_string(),
                },
            ],
            imports_seen: HashSet::new(),
            version: 1,
        };

        let config = merge_inferred(seed, &models);
        assert!(config.sinks.len() > original_sinks, "should add inferred sinks");
    }

    #[test]
    fn learned_models_serialization_roundtrip() {
        let models = LearnedModels {
            entries: vec![LearnedEntry {
                name: "execute".to_string(),
                role: Role::Sink,
                cwes: vec![89],
                confidence: Confidence::High,
                evidence: "test".to_string(),
            }],
            imports_seen: ["sqlalchemy".to_string()].into_iter().collect(),
            version: 1,
        };

        let json = serde_json::to_string(&models).unwrap();
        let deserialized: LearnedModels = serde_json::from_str(&json).unwrap();
        assert_eq!(deserialized.entries.len(), 1);
        assert_eq!(deserialized.version, 1);
    }

    #[test]
    fn no_duplicate_entries() {
        let source = r#"
import subprocess
def run(cmd):
    subprocess.run(cmd)
    subprocess.run(cmd)
    subprocess.run(cmd)
"#;
        let entries = infer_from_source(source, Language::Python, "dup.py");
        let sink_names: Vec<_> = entries.iter()
            .filter(|e| e.role == Role::Sink)
            .map(|e| &e.name)
            .collect();
        let unique: HashSet<_> = sink_names.iter().collect();
        assert_eq!(sink_names.len(), unique.len(), "should not have duplicate entries");
    }
}
