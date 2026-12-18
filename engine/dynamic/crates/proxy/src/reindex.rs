//! Graph building for project switching. Tries cache first, then full rebuild.

use wrkr_core::graph::Graph;
use std::path::Path;

const DEFAULT_BUDGET: usize = 512;

/// Build a graph for the given project path.
/// Tries loading from .wrkr/graph.bin first; if that fails, does a full sync rebuild.
pub fn build_graph_for_project(project_path: &Path) -> Graph {
    let cache_path = project_path.join(".wrkr").join("graph.bin");
    if cache_path.exists() {
        match crate::encrypted_io::load_graph_encrypted(&cache_path, DEFAULT_BUDGET) {
            Ok(graph) => {
                tracing::info!(path = %project_path.display(), "loaded graph from cache");
                return graph;
            }
            Err(e) => {
                // Fall back to unencrypted load for migration
                if let Ok(graph) = Graph::load(&cache_path, DEFAULT_BUDGET) {
                    tracing::info!(path = %project_path.display(), "loaded unencrypted graph (will encrypt on next save)");
                    return graph;
                }
                tracing::warn!(path = %cache_path.display(), err = %e, "cache invalid, rebuilding");
            }
        }
    }

    build_graph_sync(project_path)
}

fn build_graph_sync(root: &Path) -> Graph {
    let budget = load_budget(root);
    let (ignored_dirs, ignored_files, ignored_exts) = load_ignore_config(root);
    let rules = IgnoreRules {
        dirs: &ignored_dirs,
        files: &ignored_files,
        extensions: &ignored_exts,
    };
    let files = collect_files(root, &rules);

    let graph = Graph::new(budget);

    for path in &files {
        let rel = path.strip_prefix(root).unwrap_or(path);
        let file_id = graph.register_file(&rel.to_string_lossy());
        let lang = match wrkr_parser::Language::from_path(path) {
            Some(l) => l,
            None => continue,
        };
        let mut extractor = match wrkr_parser::Extractor::new() {
            Ok(e) => e,
            Err(_) => continue,
        };
        match extractor.extract(path, file_id) {
            Ok(symbols) => {
                for sym in symbols {
                    graph.insert(sym);
                }
            }
            Err(_) => {}
        }
    }

    let mut by_lang: std::collections::HashMap<wrkr_parser::Language, Vec<(u64, String)>> =
        std::collections::HashMap::new();
    for sym in graph.all_symbols() {
        let source = sym.source();
        if !source.is_empty() {
            if let Some(lang) = wrkr_parser::Language::from_path(
                std::path::Path::new(&graph.file_path(sym.file_id).unwrap_or_default()),
            ) {
                by_lang
                    .entry(lang)
                    .or_default()
                    .push((sym.hash, source.to_string()));
            }
        }
    }

    let all_refs: Vec<(u64, String, wrkr_core::EdgeKind)> = by_lang
        .into_iter()
        .flat_map(|(lang, sym_sources)| {
            let refs_input: Vec<(u64, &str)> = sym_sources
                .iter()
                .map(|(h, s)| (*h, s.as_str()))
                .collect();
            wrkr_parser::extract_refs_batch(&refs_input, lang)
                .into_iter()
                .map(|r| (r.caller_hash, r.callee_name, refkind_to_edgekind(r.kind)))
                .collect::<Vec<_>>()
        })
        .collect();

    graph.link_typed_refs(&all_refs, None);
    graph.resolve_test_edges();

    let cache_path = root.join(".wrkr").join("graph.bin");
    let _ = std::fs::create_dir_all(cache_path.parent().unwrap());
    if let Err(e) = crate::encrypted_io::save_graph_encrypted(&graph, &cache_path) {
        tracing::warn!(err = %e, "encrypted save failed, falling back to plaintext");
        let _ = graph.save(&cache_path);
    }

    tracing::info!(
        symbols = graph.all_symbols().len(),
        files = files.len(),
        "built graph for project"
    );
    graph
}

fn refkind_to_edgekind(rk: wrkr_parser::RefKind) -> wrkr_core::EdgeKind {
    match rk {
        wrkr_parser::RefKind::Call => wrkr_core::EdgeKind::Call,
        wrkr_parser::RefKind::QualifiedCall => wrkr_core::EdgeKind::QualifiedCall,
        wrkr_parser::RefKind::Import => wrkr_core::EdgeKind::Import,
        wrkr_parser::RefKind::Inherit => wrkr_core::EdgeKind::Inherit,
        wrkr_parser::RefKind::Implement => wrkr_core::EdgeKind::Implement,
        wrkr_parser::RefKind::TypeRef => wrkr_core::EdgeKind::TypeRef,
        wrkr_parser::RefKind::Override => wrkr_core::EdgeKind::Override,
        wrkr_parser::RefKind::DbAccess => wrkr_core::EdgeKind::DbAccess,
        wrkr_parser::RefKind::Config => wrkr_core::EdgeKind::Config,
        wrkr_parser::RefKind::HttpCall => wrkr_core::EdgeKind::HttpCall,
    }
}

fn load_budget(root: &Path) -> usize {
    let path = root.join(".wrkr.toml");
    let content = match std::fs::read_to_string(&path) {
        Ok(c) => c,
        Err(_) => return DEFAULT_BUDGET,
    };
    let cfg: toml::Value = match content.parse() {
        Ok(v) => v,
        Err(_) => return DEFAULT_BUDGET,
    };
    cfg.get("index")
        .and_then(|i| i.get("budget_mb"))
        .and_then(|b| b.as_integer())
        .map(|n| n as usize)
        .unwrap_or(DEFAULT_BUDGET)
}

fn load_ignore_config(root: &Path) -> (Vec<String>, Vec<String>, Vec<String>) {
    let mut dirs = vec![
        "node_modules".into(),
        "target".into(),
        "__pycache__".into(),
        "venv".into(),
        ".venv".into(),
        "dist".into(),
        "build".into(),
        ".git".into(),
        "vendor".into(),
        "bin".into(),
        "obj".into(),
    ];
    let mut files = Vec::new();
    let mut extensions = Vec::new();

    let path = root.join(".wrkr.toml");
    let content = match std::fs::read_to_string(&path) {
        Ok(c) => c,
        Err(_) => return (dirs, files, extensions),
    };
    let cfg: toml::Value = match content.parse() {
        Ok(v) => v,
        Err(_) => return (dirs, files, extensions),
    };
    if let Some(ignore) = cfg.get("ignore") {
        if let Some(arr) = ignore.get("dirs").and_then(|v| v.as_array()) {
            for v in arr {
                if let Some(s) = v.as_str() {
                    dirs.push(s.to_string());
                }
            }
        }
        if let Some(arr) = ignore.get("files").and_then(|v| v.as_array()) {
            for v in arr {
                if let Some(s) = v.as_str() {
                    files.push(s.to_string());
                }
            }
        }
        if let Some(arr) = ignore.get("extensions").and_then(|v| v.as_array()) {
            for v in arr {
                if let Some(s) = v.as_str() {
                    extensions.push(s.to_string());
                }
            }
        }
    }
    (dirs, files, extensions)
}

struct IgnoreRules<'a> {
    dirs: &'a [String],
    files: &'a [String],
    extensions: &'a [String],
}

fn collect_files(root: &Path, rules: &IgnoreRules<'_>) -> Vec<std::path::PathBuf> {
    let mut files = Vec::new();
    collect_recursive(root, &mut files, rules);
    files
}

fn collect_recursive(
    dir: &Path,
    out: &mut Vec<std::path::PathBuf>,
    rules: &IgnoreRules<'_>,
) {
    let Ok(entries) = std::fs::read_dir(dir) else { return };

    for entry in entries.flatten() {
        let path = entry.path();
        let name = entry.file_name();
        let name_str = name.to_string_lossy();

        if name_str.starts_with('.') || rules.dirs.iter().any(|d| name_str.as_ref() == d) {
            continue;
        }

        if path.is_dir() {
            collect_recursive(&path, out, rules);
        } else if wrkr_parser::Language::from_path(&path).is_some() {
            if rules.files.iter().any(|f| name_str.as_ref() == f) {
                continue;
            }
            if rules
                .extensions
                .iter()
                .any(|ext| name_str.ends_with(ext))
            {
                continue;
            }
            out.push(path);
        }
    }
}
