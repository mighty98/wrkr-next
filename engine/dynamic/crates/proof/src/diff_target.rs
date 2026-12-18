//! Diff-aware test targeting — map git changes to impacted tests, run only what matters.
//!
//! Flow: git diff → changed files/lines → symbol lookup in graph → multi-hop BFS
//! through typed edges → impacted test IDs → minimal test set for CI.

use wrkr_core::graph::Graph;
use wrkr_core::symbol::EdgeKind;
use wrkr_parser::Language;
use serde::{Deserialize, Serialize};
use std::collections::{HashMap, HashSet, VecDeque};
use std::path::Path;

const MAX_IMPACT_DEPTH: usize = 5;

/// Structural edge kinds that propagate change impact.
const STRUCTURAL_KINDS: &[EdgeKind] = &[
    EdgeKind::Call,
    EdgeKind::QualifiedCall,
    EdgeKind::Inherit,
    EdgeKind::Implement,
    EdgeKind::Override,
    EdgeKind::TypeRef,
    EdgeKind::ApiCall,
    EdgeKind::SharedType,
];

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct DiffImpact {
    pub changed_files: Vec<String>,
    pub changed_symbols: Vec<String>,
    pub impacted_tests: Vec<ImpactedTest>,
    pub total_tests_in_repo: usize,
    pub tests_to_run: usize,
    pub skip_percentage: f64,
    pub max_depth_reached: usize,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ImpactedTest {
    pub test_file: String,
    pub test_name: String,
    pub reason: ImpactReason,
    pub confidence: f64,
    pub hops: usize,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub enum ImpactReason {
    DirectChange,
    DependencyChange,
    TransitiveDependency,
    CoChangeCorrelation,
    ConfigChange,
    SchemaChange,
    CrossRepoImpact,
}

/// Analyze a git diff and return the minimal set of tests to run.
pub fn analyze_diff(
    project_root: &Path,
    base_ref: &str,
    head_ref: &str,
    graph: &Graph,
) -> DiffImpact {
    let diff_output = wrkr_core::git::diff_refs(project_root, base_ref, head_ref);
    let changed_files = parse_changed_files(&diff_output);
    let changed_symbols = resolve_symbols(&changed_files, graph, project_root);
    let all_test_files = find_all_tests(graph);
    let impacted = find_impacted_tests(&changed_files, &changed_symbols, graph);
    let total = all_test_files.len();
    let to_run = impacted.len();
    let skip_pct = if total > 0 { ((total - to_run) as f64 / total as f64) * 100.0 } else { 0.0 };
    let max_depth = impacted.iter().map(|t| t.hops).max().unwrap_or(0);

    DiffImpact {
        changed_files,
        changed_symbols,
        impacted_tests: impacted,
        total_tests_in_repo: total,
        tests_to_run: to_run,
        skip_percentage: skip_pct,
        max_depth_reached: max_depth,
    }
}

/// Analyze unstaged changes (working tree diff).
pub fn analyze_working_tree(project_root: &Path, graph: &Graph) -> DiffImpact {
    analyze_diff(project_root, "HEAD", "", graph)
}

fn parse_changed_files(diff: &str) -> Vec<String> {
    let mut files = Vec::new();
    for line in diff.lines() {
        if line.starts_with("diff --git") {
            if let Some(bpath) = line.split(" b/").nth(1) {
                files.push(bpath.to_string());
            }
        }
    }
    files
}

fn resolve_symbols(files: &[String], graph: &Graph, _root: &Path) -> Vec<String> {
    let mut symbols = Vec::new();
    for sym in graph.all_symbols() {
        let sym_file = graph.file_path(sym.file_id).unwrap_or_default();
        if files.iter().any(|f| sym_file == *f || sym_file.ends_with(f.as_str())) {
            symbols.push(sym.name.clone());
        }
    }
    symbols
}

fn find_all_tests(graph: &Graph) -> Vec<String> {
    graph.all_symbols()
        .iter()
        .filter(|s| is_test_symbol(s, graph))
        .map(|s| {
            let file = graph.file_path(s.file_id).unwrap_or_default();
            format!("{}::{}", file, s.name)
        })
        .collect()
}

fn is_test_symbol(sym: &wrkr_core::Symbol, graph: &Graph) -> bool {
    let file = graph.file_path(sym.file_id).unwrap_or_default();
    sym.kind == wrkr_core::symbol::Kind::Test
        || sym.name.starts_with("test_") || sym.name.contains("_test")
        || file.contains("/test") || file.contains("/spec")
        || file.ends_with(".test.ts") || file.ends_with(".spec.ts")
        || file.ends_with("_test.rs") || file.ends_with("_test.go")
        || file.ends_with("_test.py")
}

fn find_impacted_tests(
    changed_files: &[String],
    changed_symbols: &[String],
    graph: &Graph,
) -> Vec<ImpactedTest> {
    let changed_hashes: HashSet<u64> = graph.all_symbols().iter()
        .filter(|s| changed_symbols.contains(&s.name))
        .map(|s| s.hash)
        .collect();
    let changed_file_set: HashSet<&str> = changed_files.iter().map(|s| s.as_str()).collect();

    let config_change = changed_files.iter().any(|f| {
        f.ends_with(".toml") || f.ends_with(".yaml") || f.ends_with(".yml")
            || f.ends_with(".json") || f.contains("schema") || f.contains("migration")
            || f.ends_with(".env") || f.ends_with("Dockerfile")
    });

    // Phase 1: BFS from every changed symbol, walking structural edges up to
    // MAX_IMPACT_DEPTH hops. Track the distance each reachable symbol is from
    // the change origin — this becomes the confidence decay factor.
    let blast_radius = compute_blast_radius(&changed_hashes, graph);

    // Phase 2: Walk every test symbol and check if it's inside the blast radius.
    let mut impacted = Vec::new();
    let mut seen = HashSet::new();

    for sym in graph.all_symbols() {
        if !is_test_symbol(&sym, graph) { continue; }

        let file = graph.file_path(sym.file_id).unwrap_or_default();
        let key = format!("{}::{}", file, sym.name);
        if seen.contains(&key) { continue; }

        // Direct change: test file itself changed
        if changed_file_set.contains(file.as_str()) {
            seen.insert(key);
            impacted.push(ImpactedTest {
                test_file: file, test_name: sym.name.clone(),
                reason: ImpactReason::DirectChange, confidence: 1.0, hops: 0,
            });
            continue;
        }

        // Multi-hop impact: test (or any of its direct deps) is in the blast radius
        if let Some(&(hops, _cross)) = blast_radius.get(&sym.hash) {
            seen.insert(key);
            let (reason, conf) = impact_from_hops(hops, false);
            impacted.push(ImpactedTest {
                test_file: file, test_name: sym.name.clone(),
                reason, confidence: conf, hops,
            });
            continue;
        }

        // Also check if any of the test's direct outgoing deps are in the blast radius
        let best = sym.outgoing.iter()
            .filter(|e| STRUCTURAL_KINDS.contains(&e.kind))
            .filter_map(|e| blast_radius.get(&e.target))
            .min_by_key(|&&(h, _)| h);

        if let Some(&(dep_hops, cross)) = best {
            let effective_hops = dep_hops + 1;
            seen.insert(key);
            let (reason, conf) = impact_from_hops(effective_hops, cross);
            impacted.push(ImpactedTest {
                test_file: file, test_name: sym.name.clone(),
                reason, confidence: conf, hops: effective_hops,
            });
            continue;
        }

        // Co-change correlation
        let cochange_hit = sym.outgoing.iter()
            .any(|e| e.kind == EdgeKind::Cochange && changed_hashes.contains(&e.target));
        if cochange_hit {
            seen.insert(key.clone());
            impacted.push(ImpactedTest {
                test_file: file, test_name: sym.name.clone(),
                reason: ImpactReason::CoChangeCorrelation, confidence: 0.6, hops: 1,
            });
            continue;
        }

        // Config/schema change → e2e/integration tests
        if config_change && (file.contains("e2e") || file.contains("integration")) {
            seen.insert(key);
            impacted.push(ImpactedTest {
                test_file: file, test_name: sym.name.clone(),
                reason: ImpactReason::ConfigChange, confidence: 0.7, hops: 0,
            });
        }
    }

    impacted.sort_by(|a, b| {
        b.confidence.partial_cmp(&a.confidence)
            .unwrap_or(std::cmp::Ordering::Equal)
            .then_with(|| a.hops.cmp(&b.hops))
    });
    impacted
}

/// BFS from all changed symbols through structural edges.
/// Returns: hash → (min_hops_from_change, crossed_repo_boundary).
fn compute_blast_radius(
    changed_hashes: &HashSet<u64>,
    graph: &Graph,
) -> HashMap<u64, (usize, bool)> {
    let mut visited: HashMap<u64, (usize, bool)> = HashMap::new();
    let mut queue: VecDeque<(u64, usize, bool)> = VecDeque::new();

    for &hash in changed_hashes {
        visited.insert(hash, (0, false));
        queue.push_back((hash, 0, false));
    }

    while let Some((hash, depth, crossed)) = queue.pop_front() {
        if depth >= MAX_IMPACT_DEPTH { continue; }

        let sym = match graph.get(hash) {
            Some(s) => s,
            None => continue,
        };

        // Walk INCOMING edges: if X calls Y and Y changed, X is impacted.
        for edge in &sym.incoming {
            if !STRUCTURAL_KINDS.contains(&edge.kind) { continue; }

            let next_depth = depth + 1;
            let next_cross = crossed || edge.cross_repo.is_some();
            let dominated = visited.get(&edge.target)
                .map_or(false, |&(d, _)| d <= next_depth);
            if dominated { continue; }

            visited.insert(edge.target, (next_depth, next_cross));
            queue.push_back((edge.target, next_depth, next_cross));
        }
    }

    visited
}

fn impact_from_hops(hops: usize, cross_repo: bool) -> (ImpactReason, f64) {
    if cross_repo {
        let conf = (0.85 * 0.9_f64.powi(hops as i32)).max(0.3);
        return (ImpactReason::CrossRepoImpact, conf);
    }
    match hops {
        0 => (ImpactReason::DirectChange, 1.0),
        1 => (ImpactReason::DependencyChange, 0.95),
        2 => (ImpactReason::TransitiveDependency, 0.85),
        3 => (ImpactReason::TransitiveDependency, 0.75),
        4 => (ImpactReason::TransitiveDependency, 0.65),
        _ => (ImpactReason::TransitiveDependency, 0.55),
    }
}

/// Generate a CI-friendly test filter command for the given language/runner.
pub fn generate_ci_filter(impact: &DiffImpact, lang: Language) -> String {
    if impact.impacted_tests.is_empty() {
        return "echo 'No tests impacted by this diff'".into();
    }

    let test_names: Vec<&str> = impact.impacted_tests.iter().map(|t| t.test_name.as_str()).collect();

    match lang {
        Language::Rust => {
            let filter = test_names.join("|");
            format!("cargo test -- --test-threads=1 '{}'", filter)
        }
        Language::Python => {
            let filter = test_names.iter().map(|n| format!("-k \"{}\"", n)).collect::<Vec<_>>().join(" or ");
            format!("pytest {}", filter)
        }
        Language::Tsx | Language::TypeScript => {
            let files: Vec<&str> = impact.impacted_tests.iter().map(|t| t.test_file.as_str()).collect();
            let unique: HashSet<&&str> = files.iter().collect();
            let file_list = unique.iter().map(|f| format!("\"{}\"", f)).collect::<Vec<_>>().join(" ");
            format!("npx vitest run {}", file_list)
        }
        Language::Go => {
            let filter = test_names.join("|");
            format!("go test -run '{}' ./...", filter)
        }
        Language::Java => {
            let filter = test_names.join(",");
            format!("mvn test -Dtest={}", filter)
        }
        _ => {
            format!("# {} impacted tests — run selectively", impact.tests_to_run)
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use wrkr_core::symbol::{Kind, Symbol, Edge, EdgeKind};

    #[test]
    fn parse_changed_files_works() {
        let diff = "diff --git a/src/lib.rs b/src/lib.rs\n--- a/src/lib.rs\n+++ b/src/lib.rs\n";
        let files = parse_changed_files(diff);
        assert_eq!(files, vec!["src/lib.rs"]);
    }

    #[test]
    fn config_files_detected() {
        let files = vec!["docker-compose.yml".to_string()];
        let config = files.iter().any(|f| f.ends_with(".yml"));
        assert!(config);
    }

    #[test]
    fn multi_hop_blast_radius() {
        let graph = Graph::new(64);
        let fid = graph.register_file("src/service.py");
        let fid_t = graph.register_file("tests/test_service.py");

        // Chain: changed_fn → middle_fn → outer_fn, test depends on outer_fn
        let mut changed = Symbol::new("changed".into(), "svc::changed".into(), Kind::Function, fid, 1, 5);
        changed.set_source("def changed(): pass");
        let h_changed = changed.hash;

        let mut middle = Symbol::new("middle".into(), "svc::middle".into(), Kind::Function, fid, 6, 10);
        middle.set_source("def middle(): changed()");
        let h_middle = middle.hash;

        let mut outer = Symbol::new("outer".into(), "svc::outer".into(), Kind::Function, fid, 11, 15);
        outer.set_source("def outer(): middle()");
        let h_outer = outer.hash;

        let mut test_fn = Symbol::new("test_outer".into(), "tests::test_outer".into(), Kind::Test, fid_t, 1, 5);
        test_fn.set_source("def test_outer(): outer()");
        let h_test = test_fn.hash;

        graph.insert(changed);
        graph.insert(middle);
        graph.insert(outer);
        graph.insert(test_fn);

        // Wire: middle→changed (Call), outer→middle (Call), test→outer (Call)
        graph.add_typed_edge(h_middle, h_changed, EdgeKind::Call, 200);
        graph.add_typed_edge(h_outer, h_middle, EdgeKind::Call, 200);
        graph.add_typed_edge(h_test, h_outer, EdgeKind::Call, 200);

        let mut changed_set = HashSet::new();
        changed_set.insert(h_changed);
        let radius = compute_blast_radius(&changed_set, &graph);

        // changed is at hop 0, middle at hop 1, outer at hop 2
        assert!(radius.contains_key(&h_changed), "changed itself in radius");
        assert!(radius.contains_key(&h_middle), "middle should be 1 hop from change");
        assert!(radius.contains_key(&h_outer), "outer should be 2 hops from change");
        assert!(radius.contains_key(&h_test), "test should be 3 hops from change");
        assert_eq!(radius[&h_middle].0, 1);
        assert_eq!(radius[&h_outer].0, 2);
        assert_eq!(radius[&h_test].0, 3);
    }

    #[test]
    fn cross_repo_blast_radius_flagged() {
        let graph = Graph::new(64);
        let repo_a = graph.register_repo("api-svc".into(), "github.com/org/api-svc".into());
        let repo_b = graph.register_repo("web-app".into(), "github.com/org/web-app".into());
        let fid_a = graph.register_file("api-svc/src/handler.py");
        let fid_b = graph.register_file("web-app/src/client.ts");

        let mut handler = Symbol::new("getUsers".into(), "api::getUsers".into(), Kind::Function, fid_a, 1, 10);
        handler.repo_id = repo_a;
        handler.set_source("def getUsers(): pass");
        let h_handler = handler.hash;

        let mut client = Symbol::new("loadUsers".into(), "web::loadUsers".into(), Kind::Function, fid_b, 1, 10);
        client.repo_id = repo_b;
        client.set_source("async function loadUsers() { fetch('/api/users'); }");
        let h_client = client.hash;

        graph.insert(handler);
        graph.insert(client);
        graph.add_typed_edge(h_client, h_handler, EdgeKind::ApiCall, 220);

        let mut changed_set = HashSet::new();
        changed_set.insert(h_handler);
        let radius = compute_blast_radius(&changed_set, &graph);

        assert!(radius.contains_key(&h_client), "cross-repo client should be in blast radius");
        let (hops, crossed) = radius[&h_client];
        assert_eq!(hops, 1);
        assert!(crossed, "should flag as cross-repo");
    }

    #[test]
    fn confidence_decays_with_hops() {
        let (_, c1) = impact_from_hops(1, false);
        let (_, c2) = impact_from_hops(2, false);
        let (_, c3) = impact_from_hops(3, false);
        let (_, c5) = impact_from_hops(5, false);
        assert!(c1 > c2, "1-hop should be more confident than 2-hop");
        assert!(c2 > c3, "2-hop should be more confident than 3-hop");
        assert!(c3 > c5, "3-hop should be more confident than 5-hop");
        assert!(c5 >= 0.5, "even 5-hop should have meaningful confidence");
    }
}
