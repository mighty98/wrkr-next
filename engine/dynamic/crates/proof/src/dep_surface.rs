//! Dependency Interface Break Detection — Layer 8 of the Quality Engine.
//!
//! Detects breaking changes in dependencies by comparing the API surface
//! that the code actually uses against what the dependency provides.
//!
//! Uses the existing DepInfo from the graph (parsed from package manifests)
//! and cross-references with import statements in the code.

use wrkr_core::graph::{DepInfo, Graph};
use wrkr_core::issue::{AnalysisLevel, Category, Issue, Severity};
use wrkr_core::symbol::Kind;
use wrkr_parser::Language;
use std::collections::{HashMap, HashSet};
use std::path::Path;

/// A detected dependency interface issue.
#[derive(Debug, Clone)]
pub struct DepSurfaceIssue {
    pub kind: DepSurfaceIssueKind,
    pub file: String,
    pub line: u32,
    pub description: String,
}

#[derive(Debug, Clone, PartialEq)]
pub enum DepSurfaceIssueKind {
    MajorVersionBump,
    UnusedDependency,
    ShadowedImport,
    DeprecatedImport,
    MissingDependency,
}

/// An import statement detected in code.
#[derive(Debug, Clone)]
pub struct ImportStatement {
    pub module: String,
    pub imported_names: Vec<String>,
    pub file: String,
    pub line: u32,
    pub is_dev: bool,
}

/// Extract import statements from source code.
pub fn extract_imports(source: &str, lang: Language, file_path: &str) -> Vec<ImportStatement> {
    let mut imports = Vec::new();
    let is_test = file_path.contains("test") || file_path.contains("spec");

    for (line_num, line) in source.lines().enumerate() {
        let ln = (line_num + 1) as u32;
        let trimmed = line.trim();

        match lang {
            Language::TypeScript | Language::Tsx => {
                // import { foo, bar } from "module";
                // import module from "module";
                // const foo = require("module");
                if trimmed.starts_with("import ") {
                    if let Some(from_pos) = trimmed.find(" from ") {
                        let names = extract_import_names(&trimmed[7..from_pos]);
                        let module = extract_module_name(&trimmed[from_pos + 6..]);
                        if !module.is_empty() && !module.starts_with('.') {
                            imports.push(ImportStatement {
                                module, imported_names: names,
                                file: file_path.to_string(), line: ln, is_dev: is_test,
                            });
                        }
                    }
                }
                if trimmed.contains("require(") {
                    if let Some(module) = extract_require_module(trimmed) {
                        if !module.starts_with('.') {
                            imports.push(ImportStatement {
                                module, imported_names: Vec::new(),
                                file: file_path.to_string(), line: ln, is_dev: is_test,
                            });
                        }
                    }
                }
            }
            Language::Python => {
                // import module, from module import name
                if trimmed.starts_with("from ") {
                    let parts: Vec<&str> = trimmed.splitn(4, ' ').collect();
                    if parts.len() >= 4 && parts[2] == "import" {
                        let module = parts[1].to_string();
                        let names: Vec<String> = parts[3].split(',')
                            .map(|s| s.trim().to_string())
                            .filter(|s| !s.is_empty())
                            .collect();
                        if !module.starts_with('.') {
                            imports.push(ImportStatement {
                                module, imported_names: names,
                                file: file_path.to_string(), line: ln, is_dev: is_test,
                            });
                        }
                    }
                } else if trimmed.starts_with("import ") {
                    let module = trimmed[7..].trim().split_whitespace().next()
                        .unwrap_or("").to_string();
                    if !module.is_empty() && !module.starts_with('.') {
                        imports.push(ImportStatement {
                            module, imported_names: Vec::new(),
                            file: file_path.to_string(), line: ln, is_dev: is_test,
                        });
                    }
                }
            }
            Language::Go => {
                // import "module"
                if trimmed.starts_with("import ") || trimmed.starts_with("\"") {
                    if let Some(module) = extract_go_import(trimmed) {
                        imports.push(ImportStatement {
                            module, imported_names: Vec::new(),
                            file: file_path.to_string(), line: ln, is_dev: is_test,
                        });
                    }
                }
            }
            Language::Java => {
                // import com.example.Module;
                if trimmed.starts_with("import ") && trimmed.ends_with(';') {
                    let module = trimmed[7..trimmed.len()-1].trim().to_string();
                    let name = module.rsplit('.').next().unwrap_or("").to_string();
                    imports.push(ImportStatement {
                        module, imported_names: vec![name],
                        file: file_path.to_string(), line: ln, is_dev: is_test,
                    });
                }
            }
            Language::Rust => {
                // use crate_name::module::Item;
                if trimmed.starts_with("use ") {
                    let path = trimmed[4..].trim_end_matches(';').trim();
                    let crate_name = path.split("::").next().unwrap_or("").to_string();
                    if !crate_name.is_empty() && crate_name != "crate" && crate_name != "super"
                        && crate_name != "self" && crate_name != "std" && crate_name != "core"
                        && crate_name != "alloc"
                    {
                        let names = extract_rust_use_names(path);
                        imports.push(ImportStatement {
                            module: crate_name, imported_names: names,
                            file: file_path.to_string(), line: ln, is_dev: is_test,
                        });
                    }
                }
            }
            _ => {}
        }
    }

    imports
}

fn extract_import_names(text: &str) -> Vec<String> {
    let text = text.trim();
    if text.starts_with('{') && text.ends_with('}') {
        text[1..text.len()-1].split(',')
            .map(|s| {
                let s = s.trim();
                if let Some(pos) = s.find(" as ") { s[..pos].trim().to_string() }
                else { s.to_string() }
            })
            .filter(|s| !s.is_empty())
            .collect()
    } else if text.starts_with('*') {
        vec!["*".to_string()]
    } else {
        let name = text.split_whitespace().next().unwrap_or("").to_string();
        if name.is_empty() { Vec::new() } else { vec![name] }
    }
}

fn extract_module_name(text: &str) -> String {
    let text = text.trim().trim_end_matches(';');
    for delim in ['"', '\''] {
        if text.starts_with(delim) {
            if let Some(end) = text[1..].find(delim) {
                return text[1..1+end].to_string();
            }
        }
    }
    String::new()
}

fn extract_require_module(text: &str) -> Option<String> {
    let pos = text.find("require(")?;
    let rest = &text[pos + 8..];
    for delim in ['"', '\''] {
        if let Some(start) = rest.find(delim) {
            if let Some(end) = rest[start+1..].find(delim) {
                return Some(rest[start+1..start+1+end].to_string());
            }
        }
    }
    None
}

fn extract_go_import(line: &str) -> Option<String> {
    for delim in ['"'] {
        if let Some(start) = line.find(delim) {
            if let Some(end) = line[start+1..].find(delim) {
                return Some(line[start+1..start+1+end].to_string());
            }
        }
    }
    None
}

fn extract_rust_use_names(path: &str) -> Vec<String> {
    if let Some(brace_start) = path.find('{') {
        if let Some(brace_end) = path.find('}') {
            return path[brace_start+1..brace_end].split(',')
                .map(|s| s.trim().to_string())
                .filter(|s| !s.is_empty())
                .collect();
        }
    }
    let last = path.rsplit("::").next().unwrap_or("");
    if last.is_empty() { Vec::new() } else { vec![last.to_string()] }
}

/// Run dependency surface analysis.
pub fn analyze_dep_surface(graph: &Graph) -> Vec<DepSurfaceIssue> {
    let mut issues = Vec::new();
    let deps = graph.dependencies();
    let mut all_imports: Vec<ImportStatement> = Vec::new();

    for sym in graph.all_symbols() {
        let source = sym.source();
        if source.is_empty() { continue; }
        let file_path = graph.file_path(sym.file_id).unwrap_or_default();
        let lang = match Language::from_path(Path::new(&file_path)) {
            Some(l) => l,
            None => continue,
        };

        let imports = extract_imports(&source, lang, &file_path);
        all_imports.extend(imports);
    }

    // Build dep name lookup
    let dep_names: HashSet<String> = deps.iter()
        .map(|d| d.name.clone())
        .collect();
    let dep_versions: HashMap<String, String> = deps.iter()
        .map(|d| (d.name.clone(), d.version.clone()))
        .collect();

    // Check for major version bumps (semver: x.0.0 where x > 1)
    for dep in &deps {
        if is_major_version(&dep.version) {
            let import_count = all_imports.iter()
                .filter(|i| normalize_package_name(&i.module) == normalize_package_name(&dep.name))
                .count();
            if import_count > 0 {
                issues.push(DepSurfaceIssue {
                    kind: DepSurfaceIssueKind::MajorVersionBump,
                    file: dep.manifest_file.clone().unwrap_or_else(|| "package.json".into()),
                    line: 0,
                    description: format!(
                        "Major version `{}` of `{}` — verify API compatibility ({} import sites)",
                        dep.version, dep.name, import_count,
                    ),
                });
            }
        }
    }

    // Check for unused dependencies
    let imported_modules: HashSet<String> = all_imports.iter()
        .map(|i| normalize_package_name(&i.module))
        .collect();

    for dep in &deps {
        if dep.dev_only { continue; }
        let dep_norm = normalize_package_name(&dep.name);
        if !imported_modules.contains(&dep_norm) {
            // Could be used transitively or via config — only flag as hint
            issues.push(DepSurfaceIssue {
                kind: DepSurfaceIssueKind::UnusedDependency,
                file: dep.manifest_file.clone().unwrap_or_else(|| "package.json".into()),
                line: 0,
                description: format!(
                    "Dependency `{}` ({}) appears unused — no direct imports found",
                    dep.name, dep.version,
                ),
            });
        }
    }

    // Check for imports that don't match any declared dependency
    for import in &all_imports {
        let mod_norm = normalize_package_name(&import.module);
        if mod_norm.is_empty() { continue; }
        // Skip standard library and relative imports
        if is_std_lib(&mod_norm, &import.file) { continue; }
        if !dep_names.iter().any(|d| normalize_package_name(d) == mod_norm) {
            // Only flag if we have a non-empty dep list (manifest was parsed)
            if !deps.is_empty() {
                issues.push(DepSurfaceIssue {
                    kind: DepSurfaceIssueKind::MissingDependency,
                    file: import.file.clone(),
                    line: import.line,
                    description: format!(
                        "Import `{}` doesn't match any declared dependency — may be missing from manifest",
                        import.module,
                    ),
                });
            }
        }
    }

    issues.sort_by_key(|i| (i.file.clone(), i.line));
    issues.dedup_by(|a, b| a.file == b.file && a.description == b.description);
    issues
}

fn normalize_package_name(name: &str) -> String {
    // @scope/package → scope/package, crate-name → crate_name
    name.replace('-', "_").to_lowercase()
}

fn is_major_version(version: &str) -> bool {
    let v = version.trim_start_matches('^').trim_start_matches('~').trim_start_matches('=');
    if let Some(major) = v.split('.').next() {
        if let Ok(n) = major.parse::<u32>() {
            return n >= 2;
        }
    }
    false
}

fn is_std_lib(module: &str, file: &str) -> bool {
    // Common standard library modules
    let std_prefixes = ["os", "sys", "io", "fmt", "math", "time", "json", "http",
        "path", "fs", "net", "crypto", "util", "buffer", "stream", "events",
        "string", "collections", "sync", "testing", "log", "errors", "context",
        "reflect", "regexp", "sort", "strings", "strconv", "bytes"];
    std_prefixes.iter().any(|p| module == *p || module.starts_with(&format!("{}.", p))
        || module.starts_with(&format!("{}/", p)))
}

/// Convert DepSurfaceIssue to wrkr Issue.
pub fn dep_surface_issue_to_issue(dsi: &DepSurfaceIssue) -> Issue {
    let (severity, code) = match dsi.kind {
        DepSurfaceIssueKind::MajorVersionBump => (Severity::Warning, "DIM-DEP-001"),
        DepSurfaceIssueKind::UnusedDependency => (Severity::Info, "DIM-DEP-002"),
        DepSurfaceIssueKind::ShadowedImport => (Severity::Warning, "DIM-DEP-003"),
        DepSurfaceIssueKind::DeprecatedImport => (Severity::Warning, "DIM-DEP-004"),
        DepSurfaceIssueKind::MissingDependency => (Severity::Warning, "DIM-DEP-005"),
    };

    Issue {
        file: dsi.file.clone(),
        line: dsi.line,
        col: 0,
        end_line: dsi.line,
        end_col: 0,
        severity,
        code: leak_code(code),
        message: dsi.description.clone(),
        category: Category::Bug,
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
    fn extract_ts_imports() {
        let source = r#"
import { useState, useEffect } from "react";
import axios from "axios";
import { UserService } from "./services/user";
"#;
        let imports = extract_imports(source, Language::TypeScript, "app.tsx");
        assert_eq!(imports.len(), 2, "should skip relative import: {:?}", imports);
        assert!(imports.iter().any(|i| i.module == "react"));
        assert!(imports.iter().any(|i| i.module == "axios"));
    }

    #[test]
    fn extract_python_imports() {
        let source = r#"
from flask import Flask, request
import requests
from .utils import helper
"#;
        let imports = extract_imports(source, Language::Python, "app.py");
        assert_eq!(imports.len(), 2, "should skip relative: {:?}", imports);
        assert!(imports.iter().any(|i| i.module == "flask"));
        assert!(imports.iter().any(|i| i.module == "requests"));
    }

    #[test]
    fn extract_rust_imports() {
        let source = r#"
use serde::{Deserialize, Serialize};
use tokio::runtime::Runtime;
use crate::utils;
"#;
        let imports = extract_imports(source, Language::Rust, "main.rs");
        assert_eq!(imports.len(), 2, "should skip crate: {:?}", imports);
        assert!(imports.iter().any(|i| i.module == "serde"));
        assert!(imports.iter().any(|i| i.module == "tokio"));
    }

    #[test]
    fn normalize_names() {
        assert_eq!(normalize_package_name("my-package"), "my_package");
        assert_eq!(normalize_package_name("@scope/pkg"), "@scope/pkg");
    }

    #[test]
    fn major_version_detection() {
        assert!(is_major_version("2.0.0"));
        assert!(is_major_version("^3.1.0"));
        assert!(!is_major_version("1.0.0"));
        assert!(!is_major_version("0.5.0"));
    }
}
