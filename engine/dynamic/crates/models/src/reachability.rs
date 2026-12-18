//! Reachability analysis for SCA vulnerabilities.
//!
//! Cross-references vulnerable packages against the call graph to determine
//! if vulnerable code paths are actually invoked by the project.

use wrkr_core::graph::Graph;
use std::collections::HashSet;
use super::osv::Vulnerability;

/// Known vulnerable function signatures per package.
/// This is a curated mapping of commonly exploited entry points.
fn known_vulnerable_functions(package: &str, vuln_id: &str) -> Vec<String> {
    let lower_pkg = package.to_lowercase();
    let lower_id = vuln_id.to_lowercase();
    let mut fns = Vec::new();

    // Common patterns by package type
    if lower_pkg.contains("yaml") || lower_pkg.contains("pyyaml") {
        fns.push("yaml.load".to_string());
        fns.push("yaml.unsafe_load".to_string());
    }
    if lower_pkg.contains("lodash") {
        fns.push("merge".to_string());
        fns.push("defaultsDeep".to_string());
        fns.push("set".to_string());
        fns.push("setWith".to_string());
    }
    if lower_pkg.contains("express") && (lower_id.contains("xss") || lower_id.contains("79")) {
        fns.push("res.send".to_string());
        fns.push("res.write".to_string());
    }
    if lower_pkg.contains("axios") || lower_pkg.contains("requests") || lower_pkg.contains("reqwest") {
        fns.push("get".to_string());
        fns.push("post".to_string());
        fns.push("request".to_string());
    }
    if lower_pkg.contains("serialize") || lower_pkg.contains("pickle") || lower_pkg.contains("marshal") {
        fns.push("loads".to_string());
        fns.push("load".to_string());
        fns.push("deserialize".to_string());
    }
    if lower_pkg.contains("xml") || lower_pkg.contains("lxml") {
        fns.push("parse".to_string());
        fns.push("fromstring".to_string());
        fns.push("XMLParser".to_string());
    }

    fns
}

/// Check if any symbols in the graph import or call functions from the given package.
fn find_package_usage(graph: &Graph, package: &str) -> Vec<(u64, String)> {
    let mut usages = Vec::new();
    let lower_pkg = package.to_lowercase();
    let pkg_parts: Vec<&str> = lower_pkg.split(&['-', '_', '/', '.'][..]).collect();

    for sym in graph.all_symbols() {
        let source = sym.source();
        let lower_source = source.to_lowercase();

        let mentions_package = pkg_parts.iter().any(|part| {
            part.len() >= 3 && lower_source.contains(part)
        }) || lower_source.contains(&lower_pkg);

        if mentions_package {
            if lower_source.contains("import") || lower_source.contains("require")
                || lower_source.contains("use ") || lower_source.contains("from ")
            {
                usages.push((sym.hash, sym.fqn.clone()));
            }
        }
    }

    usages
}

/// Build a call chain from the importing symbol back to a public entry point.
fn trace_call_chain(graph: &Graph, start_hash: u64, max_depth: usize) -> Vec<String> {
    let mut chain = Vec::new();
    let mut visited = HashSet::new();
    let mut current = start_hash;

    for _ in 0..max_depth {
        if !visited.insert(current) { break; }
        if let Some(sym) = graph.get(current) {
            chain.push(sym.fqn.clone());
            // Walk to first caller
            if let Some(caller) = sym.incoming.first() {
                current = caller.target;
            } else {
                break;
            }
        } else {
            break;
        }
    }

    chain.reverse();
    chain
}

/// Analyze reachability for a set of vulnerabilities.
/// Marks each vulnerability as reachable/unreachable and attaches call chains.
pub fn analyze_reachability(
    vulns: &mut Vec<(String, Vec<Vulnerability>)>,
    graph: &Graph,
) {
    for (package, package_vulns) in vulns.iter_mut() {
        let usages = find_package_usage(graph, package);
        let has_usage = !usages.is_empty();

        for vuln in package_vulns.iter_mut() {
            if !has_usage {
                vuln.reachable = false;
                vuln.call_chain = Vec::new();
                continue;
            }

            let vuln_fns = known_vulnerable_functions(package, &vuln.id);

            if vuln_fns.is_empty() {
                // Can't determine specific function — mark reachable if imported
                vuln.reachable = true;
                vuln.call_chain = usages.iter().take(3).map(|(_, fqn)| fqn.clone()).collect();
                continue;
            }

            // Check if any known vulnerable function is called
            let mut found_chain = Vec::new();
            for (hash, _fqn) in &usages {
                if let Some(sym) = graph.get(*hash) {
                    let source = sym.source().to_lowercase();
                    for vf in &vuln_fns {
                        if source.contains(&vf.to_lowercase()) {
                            found_chain = trace_call_chain(graph, *hash, 10);
                            break;
                        }
                    }
                }
                if !found_chain.is_empty() { break; }
            }

            if !found_chain.is_empty() {
                vuln.reachable = true;
                vuln.call_chain = found_chain;
            } else {
                vuln.reachable = false;
                vuln.call_chain = Vec::new();
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn known_vuln_fns_yaml() {
        let fns = known_vulnerable_functions("pyyaml", "CVE-2020-1747");
        assert!(!fns.is_empty());
        assert!(fns.iter().any(|f| f.contains("load")));
    }

    #[test]
    fn known_vuln_fns_unknown_package() {
        let fns = known_vulnerable_functions("obscure-package-xyz", "CVE-2024-9999");
        assert!(fns.is_empty());
    }
}
