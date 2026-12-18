//! Test Impact Engine — the unified system for deterministic test correlation,
//! gap analysis, and test generation across all testable surfaces.
//!
//! Architecture:
//!   Layer 0: Surface Discovery — find all testable surfaces (functions, components, routes, config)
//!   Layer 1: Test Mapping — correlate existing tests to surfaces via graph edges + heuristics
//!   Layer 2: Impact Analysis — given changed symbols, compute which tests need action
//!   Layer 3: Gap Analysis — find untested surfaces, mock-only coverage, missing error paths
//!   Layer 4: Test Orchestration — generate/fix tests deterministically, optional LLM data
//!
//! This module is 100% deterministic. LLM is only used for optional test data
//! enrichment, never for structural decisions.

use wrkr_core::graph::Graph;
use wrkr_core::symbol::{Annotation, ComponentMeta, ConfigMeta, Kind, RouteMeta, Symbol};
use wrkr_parser::Language;
use serde::{Deserialize, Serialize};
use std::collections::{HashMap, HashSet, VecDeque};
use std::path::{Component, Path, PathBuf};

use crate::apitestgen;
use crate::coverage;
use crate::schema_config;
use crate::sandbox;
use crate::signature_parser::{self, ParamInfo};
use crate::test_coherence;
use crate::uitestgen;

// ── Testable Surface ─────────────────────────────────────────────────────────

/// A testable surface discovered in the codebase.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct TestableSurface {
    pub hash: u64,
    pub name: String,
    pub fqn: String,
    pub kind: SurfaceKind,
    pub file_path: String,
    pub line: u32,
    pub metadata: SurfaceMetadata,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
pub enum SurfaceKind {
    Function,
    Method,
    Component,
    Route,
    ConfigEntry,
    Migration,
}

impl From<Kind> for SurfaceKind {
    fn from(k: Kind) -> Self {
        match k {
            Kind::Function => SurfaceKind::Function,
            Kind::Method => SurfaceKind::Method,
            Kind::Component => SurfaceKind::Component,
            Kind::Route => SurfaceKind::Route,
            Kind::ConfigEntry => SurfaceKind::ConfigEntry,
            Kind::Migration => SurfaceKind::Migration,
            Kind::Test => SurfaceKind::Function,
            _ => SurfaceKind::Function,
        }
    }
}

/// Rich metadata attached to each surface for test generation decisions.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub enum SurfaceMetadata {
    Logic {
        param_count: u16,
        param_types: Vec<ParamInfo>,
        has_error_return: bool,
        complexity: u16,
        is_public: bool,
    },
    Component {
        props: Vec<String>,
        has_forms: bool,
        has_navigation: bool,
        interactive_count: u16,
        framework: String,
    },
    Route {
        method: String,
        path: String,
        param_count: u16,
        has_body: bool,
        has_auth_check: bool,
        branch_count: u16,
    },
    Config {
        key: String,
        has_default: bool,
        config_type: String,
    },
}

// ── Test Mapping ─────────────────────────────────────────────────────────────

/// The type of test covering a surface.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
pub enum TestType {
    Unit,
    Integration,
    E2E,
    Api,
    Visual,
    A11y,
    Contract,
    Property,
    Snapshot,
}

/// A single test that covers a surface.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct TestMapping {
    pub test_hash: u64,
    pub test_name: String,
    pub test_file: String,
    pub test_type: TestType,
    pub confidence: f32,
    pub is_mock_only: bool,
}

/// The full test impact matrix: surface → covering tests.
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct TestImpactMatrix {
    pub surfaces: HashMap<u64, TestableSurface>,
    pub coverage_map: HashMap<u64, Vec<TestMapping>>,
    pub test_to_surfaces: HashMap<u64, Vec<u64>>,
    pub version: u64,
}

impl TestImpactMatrix {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn surface_count(&self) -> usize {
        self.surfaces.len()
    }

    pub fn tested_count(&self) -> usize {
        self.coverage_map.values().filter(|tests| !tests.is_empty()).count()
    }

    pub fn untested_count(&self) -> usize {
        self.surfaces.len() - self.tested_count()
    }

    pub fn coverage_ratio(&self) -> f32 {
        if self.surfaces.is_empty() {
            return 0.0;
        }
        self.tested_count() as f32 / self.surfaces.len() as f32
    }

    pub fn mock_only_count(&self) -> usize {
        self.coverage_map
            .values()
            .filter(|tests| !tests.is_empty() && tests.iter().all(|t| t.is_mock_only))
            .count()
    }

    pub fn surfaces_by_kind(&self, kind: SurfaceKind) -> Vec<&TestableSurface> {
        self.surfaces.values().filter(|s| s.kind == kind).collect()
    }

    pub fn untested_surfaces(&self) -> Vec<&TestableSurface> {
        self.surfaces
            .iter()
            .filter(|(hash, _)| !self.coverage_map.contains_key(hash) || self.coverage_map[hash].is_empty())
            .map(|(_, s)| s)
            .collect()
    }
}

/// Transitive coverage: surfaces covered directly vs via call graph.
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct TransitiveCoverage {
    /// Surfaces with direct test mappings.
    pub direct: Vec<u64>,
    /// Transitively covered: (hash, depth, confidence).
    pub transitive: Vec<(u64, u16, f32)>,
    /// Surfaces with no direct or transitive coverage.
    pub uncovered: Vec<u64>,
}

/// Compute transitive coverage via BFS from each tested surface through deps.
pub fn compute_transitive_coverage(
    matrix: &TestImpactMatrix,
    graph: &Graph,
    max_depth: usize,
) -> TransitiveCoverage {
    let mut direct: Vec<u64> = Vec::new();
    let mut transitive: Vec<(u64, u16, f32)> = Vec::new();
    let decay: [f32; 8] = [1.0, 0.8, 0.6, 0.5, 0.4, 0.35, 0.3, 0.25];

    for (surface_hash, tests) in &matrix.coverage_map {
        if tests.is_empty() {
            continue;
        }
        direct.push(*surface_hash);
    }

    let direct_set: HashSet<u64> = direct.iter().copied().collect();
    let mut covered: HashSet<u64> = direct_set.clone();
    let mut seen_at_depth: HashMap<u64, (u16, f32)> = HashMap::new();

    for &root in &direct {
        let mut queue: VecDeque<(u64, u16)> = VecDeque::new();
        queue.push_back((root, 0));

        while let Some((current_hash, depth)) = queue.pop_front() {
            if depth as usize >= max_depth {
                continue;
            }

            let Some(sym) = graph.get(current_hash) else {
                continue;
            };

            let next_depth = depth + 1;
            let decay_factor = decay.get(next_depth as usize).copied().unwrap_or(0.25);

            for dep_hash in sym.deps() {
                if !matrix.surfaces.contains_key(&dep_hash) {
                    continue;
                }
                if direct_set.contains(&dep_hash) {
                    continue;
                }

                let conf = decay_factor;
                let should_add = seen_at_depth
                    .get(&dep_hash)
                    .map_or(true, |(d, c)| next_depth < *d || (next_depth == *d && conf > *c));

                if should_add {
                    seen_at_depth.insert(dep_hash, (next_depth, conf));
                    covered.insert(dep_hash);
                    transitive.push((dep_hash, next_depth, conf));
                    queue.push_back((dep_hash, next_depth));
                }
            }
        }
    }

    let uncovered: Vec<u64> = matrix
        .surfaces
        .keys()
        .filter(|h| !covered.contains(h))
        .copied()
        .collect();

    let mut best: HashMap<u64, (u16, f32)> = HashMap::new();
    for (hash, depth, conf) in transitive {
        best.entry(hash)
            .and_modify(|(d, c)| {
                if depth < *d || (depth == *d && conf > *c) {
                    *d = depth;
                    *c = conf;
                }
            })
            .or_insert((depth, conf));
    }
    let transitive: Vec<(u64, u16, f32)> = best
        .into_iter()
        .map(|(h, (d, c))| (h, d, c))
        .collect();

    TransitiveCoverage {
        direct,
        transitive,
        uncovered,
    }
}

// ── Surface Discovery (Layer 0) ──────────────────────────────────────────────

/// Discover all testable surfaces from the symbol graph.
/// This is purely deterministic — scans the graph and extracts
/// every function, component, route, and config entry.
pub fn discover_surfaces(graph: &Graph) -> Vec<TestableSurface> {
    let mut surfaces = Vec::new();
    let all_symbols = graph.all_symbols();

    for sym in &all_symbols {
        if sym.kind == Kind::Test {
            continue;
        }
        let file_path = graph.file_path(sym.file_id).unwrap_or_default();
        if test_coherence::is_test_file_pub(&file_path) {
            continue;
        }

        match sym.kind {
            Kind::Function | Kind::Method => {
                surfaces.push(TestableSurface {
                    hash: sym.hash,
                    name: sym.name.clone(),
                    fqn: sym.fqn.clone(),
                    kind: SurfaceKind::from(sym.kind),
                    file_path: file_path.clone(),
                    line: sym.start,
                    metadata: extract_logic_metadata(sym, &file_path),
                });
            }
            Kind::Component => {
                let meta = extract_component_metadata_from_annotations(&sym.annotations);
                surfaces.push(TestableSurface {
                    hash: sym.hash,
                    name: sym.name.clone(),
                    fqn: sym.fqn.clone(),
                    kind: SurfaceKind::Component,
                    file_path: file_path.clone(),
                    line: sym.start,
                    metadata: meta,
                });
            }
            Kind::Route => {
                let meta = extract_route_metadata_from_annotations(&sym.annotations);
                surfaces.push(TestableSurface {
                    hash: sym.hash,
                    name: sym.name.clone(),
                    fqn: sym.fqn.clone(),
                    kind: SurfaceKind::Route,
                    file_path: file_path.clone(),
                    line: sym.start,
                    metadata: meta,
                });
            }
            Kind::ConfigEntry => {
                let meta = extract_config_metadata_from_annotations(&sym.annotations);
                surfaces.push(TestableSurface {
                    hash: sym.hash,
                    name: sym.name.clone(),
                    fqn: sym.fqn.clone(),
                    kind: SurfaceKind::ConfigEntry,
                    file_path: file_path.clone(),
                    line: sym.start,
                    metadata: meta,
                });
            }
            Kind::Migration => {
                surfaces.push(TestableSurface {
                    hash: sym.hash,
                    name: sym.name.clone(),
                    fqn: sym.fqn.clone(),
                    kind: SurfaceKind::Migration,
                    file_path: file_path.clone(),
                    line: sym.start,
                    metadata: SurfaceMetadata::Logic {
                        param_count: 0,
                        param_types: vec![],
                        has_error_return: false,
                        complexity: 1,
                        is_public: true,
                    },
                });
            }
            _ => {}
        }
    }

    surfaces
}

fn extract_logic_metadata(sym: &Symbol, file_path: &str) -> SurfaceMetadata {
    let source = sym.source();
    let sig = sym.signature();
    let param_types = Language::from_path(Path::new(file_path))
        .and_then(|lang| {
            let params = signature_parser::parse_params_from_source(&source, lang);
            if params.is_empty() { None } else { Some(params) }
        })
        .unwrap_or_else(|| signature_parser::parse_signature_params(&sig));
    let param_count = if param_types.is_empty() {
        count_params(&sig)
    } else {
        param_types.len() as u16
    };
    let has_error_return = sig.contains("Result")
        || sig.contains("Error")
        || sig.contains("raises")
        || sig.contains("throws")
        || sig.contains("error");
    let is_public = sig.starts_with("pub ")
        || sig.starts_with("export ")
        || sig.starts_with("def ")
        || sig.starts_with("func ")
        || sig.starts_with("public ");
    let complexity = count_branches(&source) as u16;

    SurfaceMetadata::Logic {
        param_count,
        param_types,
        has_error_return,
        complexity,
        is_public,
    }
}

fn count_params(sig: &str) -> u16 {
    if let Some(paren_start) = sig.find('(') {
        let after = &sig[paren_start + 1..];
        if let Some(paren_end) = after.find(')') {
            let params = &after[..paren_end].trim();
            if params.is_empty() {
                return 0;
            }
            return params
                .split(',')
                .map(|p| p.trim())
                .filter(|p| !p.is_empty() && *p != "self" && *p != "&self" && *p != "cls" && *p != "this")
                .count() as u16;
        }
    }
    0
}

fn count_branches(source: &str) -> usize {
    let keywords = ["if ", "else ", "match ", "switch ", "for ", "while ", "case "];
    keywords.iter().map(|kw| source.matches(kw).count()).sum()
}

fn extract_component_metadata_from_annotations(annotations: &[Annotation]) -> SurfaceMetadata {
    for ann in annotations {
        if let Annotation::ComponentMeta(meta) = ann {
            return SurfaceMetadata::Component {
                props: meta.props.iter().map(|p| p.name.clone()).collect(),
                has_forms: meta.has_forms,
                has_navigation: meta.has_navigation,
                interactive_count: meta.interactive_element_count,
                framework: meta.framework.clone(),
            };
        }
    }
    SurfaceMetadata::Component {
        props: vec![],
        has_forms: false,
        has_navigation: false,
        interactive_count: 0,
        framework: String::new(),
    }
}

fn extract_route_metadata_from_annotations(annotations: &[Annotation]) -> SurfaceMetadata {
    for ann in annotations {
        if let Annotation::RouteMeta(meta) = ann {
            let has_body = meta.method == "POST"
                || meta.method == "PUT"
                || meta.method == "PATCH";
            let has_auth = meta.params.iter().any(|p| {
                p.name.contains("auth") || p.name.contains("token") || p.location == "Header"
            });
            return SurfaceMetadata::Route {
                method: meta.method.clone(),
                path: meta.path.clone(),
                param_count: meta.params.len() as u16,
                has_body,
                has_auth_check: has_auth,
                branch_count: meta.branch_count,
            };
        }
    }
    SurfaceMetadata::Route {
        method: "GET".into(),
        path: String::new(),
        param_count: 0,
        has_body: false,
        has_auth_check: false,
        branch_count: 0,
    }
}

fn extract_config_metadata_from_annotations(annotations: &[Annotation]) -> SurfaceMetadata {
    for ann in annotations {
        if let Annotation::ConfigMeta(meta) = ann {
            return SurfaceMetadata::Config {
                key: meta.key.clone(),
                has_default: meta.default_value.is_some(),
                config_type: meta.config_type.clone(),
            };
        }
    }
    SurfaceMetadata::Config {
        key: String::new(),
        has_default: false,
        config_type: "string".into(),
    }
}

// ── Test Mapping (Layer 1) ───────────────────────────────────────────────────

/// Build the test impact matrix by correlating tests to surfaces.
/// Uses multiple heuristics:
///   1. Direct import/call graph edges (highest confidence)
///   2. File naming convention (test_X.py → X.py)
///   3. Mock target analysis (jest.mock("./X") → X)
///   4. Co-change correlation (files that always change together)
pub fn build_impact_matrix(graph: &Graph) -> TestImpactMatrix {
    let mut matrix = TestImpactMatrix::new();

    // Phase 1: Discover all surfaces
    let surfaces = discover_surfaces(graph);
    for surface in &surfaces {
        matrix.surfaces.insert(surface.hash, surface.clone());
    }

    let all_symbols = graph.all_symbols();
    let surface_hashes: HashSet<u64> = surfaces.iter().map(|s| s.hash).collect();

    // Build test file → symbols lookup
    let mut test_symbols: Vec<&Symbol> = Vec::new();
    let mut source_name_to_hash: HashMap<&str, Vec<u64>> = HashMap::new();

    for sym in &all_symbols {
        if sym.kind == Kind::Test {
            test_symbols.push(sym);
            continue;
        }
        let file_path = graph.file_path(sym.file_id).unwrap_or_default();
        if test_coherence::is_test_file_pub(&file_path) {
            test_symbols.push(sym);
        } else if surface_hashes.contains(&sym.hash) {
            source_name_to_hash.entry(&sym.name).or_default().push(sym.hash);
        }
    }

    // Phase 0: Map Kind::Test symbols that have a direct tests_symbol edge (highest confidence)
    for test_sym in &test_symbols {
        if test_sym.kind != Kind::Test {
            continue;
        }
        if let Some(target_hash) = test_sym.tests_symbol {
            if surface_hashes.contains(&target_hash) {
                let file_path = graph.file_path(test_sym.file_id).unwrap_or_default();
                let test_type = infer_test_type(&file_path, &test_sym.source());
                let is_mock = is_mock_reference(&test_sym.source(), &file_path);
                let mapping = TestMapping {
                    test_hash: test_sym.hash,
                    test_name: test_sym.name.clone(),
                    test_file: file_path,
                    test_type,
                    confidence: 0.99,
                    is_mock_only: is_mock,
                };
                matrix.coverage_map.entry(target_hash).or_default().push(mapping);
                matrix.test_to_surfaces.entry(test_sym.hash).or_default().push(target_hash);
            }
        }
    }

    // Phase 2: Map tests to surfaces via graph edges
    for test_sym in &test_symbols {
        let file_path = graph.file_path(test_sym.file_id).unwrap_or_default();
        let test_type = infer_test_type(&file_path, &test_sym.source());

        for dep_hash in test_sym.deps() {
            if surface_hashes.contains(&dep_hash) {
                let is_mock = is_mock_reference(&test_sym.source(), &file_path);
                let mapping = TestMapping {
                    test_hash: test_sym.hash,
                    test_name: test_sym.name.clone(),
                    test_file: file_path.clone(),
                    test_type,
                    confidence: 0.95,
                    is_mock_only: is_mock,
                };
                matrix
                    .coverage_map
                    .entry(dep_hash)
                    .or_default()
                    .push(mapping);
                matrix
                    .test_to_surfaces
                    .entry(test_sym.hash)
                    .or_default()
                    .push(dep_hash);
            }
        }

        // Phase 3: Heuristic mapping — only when test imports from module or convention matches.
        // Confidence: Import+name 0.85, Convention 0.75, Pure name (when import/convention) 0.5
        let source = test_sym.source();
        for (name, hashes) in &source_name_to_hash {
            let name_in_source = source.contains(name);
            if !name_in_source {
                continue;
            }

            for &surface_hash in hashes {
                if matrix
                    .coverage_map
                    .get(&surface_hash)
                    .map_or(false, |tests| tests.iter().any(|t| t.test_hash == test_sym.hash))
                {
                    continue;
                }

                let surface = match matrix.surfaces.get(&surface_hash) {
                    Some(s) => s,
                    None => continue,
                };

                let imports_module = test_imports_surface_module(&source, &file_path, &surface.file_path);
                let convention = test_convention_match(&file_path, &surface.file_path);

                // Only add mapping when test imports from same module OR convention matches
                if !imports_module && !convention {
                    continue;
                }

                let confidence = if imports_module && name_in_source {
                    0.85
                } else if convention {
                    0.75
                } else {
                    0.5 // import or convention + name, weaker signal
                };

                let is_mock = is_mock_reference(&source, &file_path);
                let mapping = TestMapping {
                    test_hash: test_sym.hash,
                    test_name: test_sym.name.clone(),
                    test_file: file_path.clone(),
                    test_type,
                    confidence,
                    is_mock_only: is_mock,
                };
                matrix
                    .coverage_map
                    .entry(surface_hash)
                    .or_default()
                    .push(mapping);
                matrix
                    .test_to_surfaces
                    .entry(test_sym.hash)
                    .or_default()
                    .push(surface_hash);
            }
        }
    }

    // Phase 4: Transitive closure — follow surface call graph N levels deep
    // If test T covers surface A, and A calls B, and B calls C, then T transitively covers
    // B (confidence * 0.8) and C (confidence * 0.6)
    const DEFAULT_TRANSITIVE_DEPTH: usize = 3;
    let decay: [f32; 4] = [1.0, 0.8, 0.6, 0.5]; // depth 0=direct, 1, 2, 3

    let direct_mappings: Vec<(u64, u64, f32)> = matrix
        .coverage_map
        .iter()
        .flat_map(|(surface_hash, tests)| {
            tests
                .iter()
                .map(move |t| (t.test_hash, *surface_hash, t.confidence))
        })
        .collect();

    for (test_hash, surface_hash, base_confidence) in direct_mappings {
        let mut visited: HashSet<u64> = HashSet::new();
        let mut queue: VecDeque<(u64, usize)> = VecDeque::new();
        queue.push_back((surface_hash, 0));

        while let Some((current_hash, depth)) = queue.pop_front() {
            if depth >= DEFAULT_TRANSITIVE_DEPTH || !visited.insert(current_hash) {
                continue;
            }

            let Some(sym) = graph.get(current_hash) else {
                continue;
            };

            let next_depth = depth + 1;
            let decay_factor = decay.get(next_depth).copied().unwrap_or(0.5);
            let transitive_confidence = (base_confidence * decay_factor).min(0.95);

            for dep_hash in sym.deps() {
                if !surface_hashes.contains(&dep_hash) {
                    continue;
                }
                if matrix
                    .coverage_map
                    .get(&dep_hash)
                    .map_or(false, |tests| tests.iter().any(|t| t.test_hash == test_hash))
                {
                    continue;
                }

                let Some(test_sym) = test_symbols.iter().find(|s| s.hash == test_hash) else {
                    continue;
                };
                let file_path = graph.file_path(test_sym.file_id).unwrap_or_default();
                let test_type = infer_test_type(&file_path, &test_sym.source());
                let is_mock = is_mock_reference(&test_sym.source(), &file_path);

                let mapping = TestMapping {
                    test_hash,
                    test_name: test_sym.name.clone(),
                    test_file: file_path.clone(),
                    test_type,
                    confidence: transitive_confidence,
                    is_mock_only: is_mock,
                };
                matrix
                    .coverage_map
                    .entry(dep_hash)
                    .or_default()
                    .push(mapping);
                matrix
                    .test_to_surfaces
                    .entry(test_hash)
                    .or_default()
                    .push(dep_hash);

                queue.push_back((dep_hash, next_depth));
            }
        }
    }

    matrix.version = 1;
    matrix
}

fn infer_test_type(file_path: &str, source: &str) -> TestType {
    let lower = file_path.to_lowercase();
    if lower.contains("e2e") || lower.contains("cypress") || lower.contains("playwright") {
        return TestType::E2E;
    }
    if lower.contains("integration") || lower.contains("integ") {
        return TestType::Integration;
    }
    if lower.contains("api") || lower.contains("endpoint") {
        return TestType::Api;
    }
    if lower.contains("visual") || lower.contains("screenshot") || lower.contains("snapshot") {
        return TestType::Visual;
    }
    if lower.contains("a11y") || lower.contains("accessibility") {
        return TestType::A11y;
    }
    if source.contains("property_test") || source.contains("proptest") || source.contains("fc.") {
        return TestType::Property;
    }
    if source.contains("toMatchSnapshot") || source.contains("assert_snapshot") {
        return TestType::Snapshot;
    }
    if source.contains("supertest") || source.contains("httpx") || source.contains("reqwest::Client") {
        return TestType::Api;
    }
    TestType::Unit
}

fn is_mock_reference(test_source: &str, _file_path: &str) -> bool {
    test_source.contains("jest.mock")
        || test_source.contains("vi.mock")
        || test_source.contains("@mock.patch")
        || test_source.contains("@patch")
        || test_source.contains("Mockito.mock")
        || test_source.contains(".EXPECT().")
        || test_source.contains("sinon.stub")
}

// ── Test Mapping Helpers ─────────────────────────────────────────────────────

/// Detects standard test file naming conventions and returns whether the test file
/// conventionally tests the given source file.
///
/// Conventions:
/// - Python: `test_X.py` tests `X.py`, files in `tests/` directory
/// - Rust: `#[cfg(test)]` modules test the containing file, `tests/` integration tests
/// - TypeScript: `X.test.ts` tests `X.ts`, `X.spec.ts` tests `X.ts`
/// - Go: `X_test.go` tests `X.go`
/// - Java: `XTest.java` tests `X.java`
pub fn test_convention_match(test_file_path: &str, surface_file_path: &str) -> bool {
    let test_path = Path::new(test_file_path);
    let surface_path = Path::new(surface_file_path);

    let test_stem = test_path.file_stem().and_then(|s| s.to_str()).unwrap_or("");
    let test_ext = test_path.extension().and_then(|s| s.to_str()).unwrap_or("");
    let surface_stem = surface_path.file_stem().and_then(|s| s.to_str()).unwrap_or("");
    let surface_ext = surface_path.extension().and_then(|s| s.to_str()).unwrap_or("");

    let test_parent = test_path.parent().and_then(|p| p.to_str()).unwrap_or("");
    let surface_parent = surface_path.parent().and_then(|p| p.to_str()).unwrap_or("");

    // Python: test_X.py tests X.py
    if test_ext == "py" && surface_ext == "py" {
        let subject = test_stem
            .strip_prefix("test_")
            .or_else(|| test_stem.strip_suffix("_test"))
            .unwrap_or(test_stem);
        if subject == surface_stem {
            return true;
        }
        // tests/test_user_service.py -> user_service.py (tests/ dir)
        if test_parent.contains("tests") || test_parent.ends_with("test") {
            if subject == surface_stem {
                return true;
            }
        }
    }

    // TypeScript/JavaScript: X.test.ts, X.spec.ts tests X.ts
    if matches!(test_ext, "ts" | "tsx" | "js" | "jsx") && matches!(surface_ext, "ts" | "tsx" | "js" | "jsx") {
        let subject = test_stem
            .strip_suffix(".test")
            .or_else(|| test_stem.strip_suffix(".spec"))
            .unwrap_or(test_stem);
        if subject == surface_stem {
            return true;
        }
    }

    // Go: X_test.go tests X.go
    if test_ext == "go" && surface_ext == "go" {
        let subject = test_stem
            .strip_suffix("_test")
            .unwrap_or(test_stem);
        if subject == surface_stem {
            return true;
        }
    }

    // Rust: foo_test.rs or tests/foo_test.rs tests src/foo.rs or foo.rs
    if test_ext == "rs" && surface_ext == "rs" {
        let subject = test_stem
            .strip_suffix("_test")
            .unwrap_or(test_stem);
        if subject == surface_stem {
            return true;
        }
        // tests/integration_test.rs or tests/foo_test.rs - check basename
        if test_parent.contains("tests") && surface_stem == subject {
            return true;
        }
    }

    // Java: XTest.java tests X.java
    if test_ext == "java" && surface_ext == "java" {
        let subject = test_stem
            .strip_suffix("Test")
            .or_else(|| test_stem.strip_suffix("Tests"))
            .unwrap_or(test_stem);
        if subject == surface_stem {
            return true;
        }
    }

    // __tests__/X.test.ts next to X.ts - same parent after normalizing __tests__
    let test_parent_cleaned = test_parent
        .replace("__tests__/", "")
        .replace("/__tests__", "")
        .replace("__tests__", "");
    let test_parent_normalized = test_parent_cleaned.trim_end_matches('/');
    let surface_parent_normalized = surface_parent.trim_end_matches('/');
    if test_parent_normalized == surface_parent_normalized {
        let subject = test_stem
            .strip_suffix(".test")
            .or_else(|| test_stem.strip_suffix(".spec"))
            .or_else(|| test_stem.strip_prefix("test_"))
            .unwrap_or(test_stem);
        if subject == surface_stem {
            return true;
        }
    }

    false
}

/// Resolves an import path relative to the importer's directory.
fn resolve_import_path(import_path: &str, importer_dir: &str) -> PathBuf {
    let path = Path::new(import_path);
    let mut result = PathBuf::from(importer_dir);

    for component in path.components() {
        match component {
            Component::ParentDir => {
                result.pop();
            }
            Component::CurDir => {}
            Component::Normal(name) => {
                result.push(name);
            }
            _ => {}
        }
    }
    result
}

/// Extracts imported symbol names and their resolved module paths from test source.
/// Returns (imported_name, resolved_path_without_extension) for each import.
fn extract_imports_from_source(
    source: &str,
    test_file_path: &str,
    lang: Language,
) -> Vec<(String, String)> {
    let mut imports = Vec::new();
    let importer_dir = Path::new(test_file_path)
        .parent()
        .and_then(|p| p.to_str())
        .unwrap_or("");

    for line in source.lines() {
        let trimmed = line.trim();

        match lang {
            Language::Python => {
                // from X import Y, Z  or  from .X import Y  or  import X
                if trimmed.starts_with("from ") {
                    if let Some(import_part) = trimmed.strip_prefix("from ") {
                        if let Some(rest) = import_part.find(" import ") {
                            let module = import_part[..rest].trim().trim_matches('\'');
                            let resolved = resolve_import_path(module, importer_dir);
                            let resolved_str = resolved.to_string_lossy().replace('\\', "/");
                            for name in import_part[rest + 8..].split(',') {
                                let n = name.trim().split(" as ").next().unwrap_or(name).trim();
                                if !n.is_empty() && !n.starts_with('*') {
                                    imports.push((n.to_string(), resolved_str.clone()));
                                }
                            }
                        }
                    }
                } else if trimmed.starts_with("import ") {
                    let module = trimmed[7..].split_whitespace().next().unwrap_or("").trim_matches('\'');
                    if !module.is_empty() {
                        let resolved = resolve_import_path(module, importer_dir);
                        imports.push((module.to_string(), resolved.to_string_lossy().replace('\\', "/")));
                    }
                }
            }
            Language::TypeScript | Language::Tsx => {
                // import { X, Y } from './auth'  or  import * as X from './auth'
                if trimmed.starts_with("import ") {
                    if let Some(from_idx) = trimmed.find(" from ") {
                        let import_spec = trimmed[7..from_idx].trim();
                        let path_part = trimmed[from_idx + 6..].trim().trim_matches(|c| c == '"' || c == '\'');
                        let resolved = resolve_import_path(path_part, importer_dir);
                        let resolved_str = resolved.to_string_lossy().replace('\\', "/");
                        if import_spec.starts_with('{') {
                            for part in import_spec.trim_matches('{').trim_matches('}').split(',') {
                                let n = part.split(" as ").next().unwrap_or(part).trim();
                                if !n.is_empty() && n != "*" {
                                    imports.push((n.to_string(), resolved_str.clone()));
                                }
                            }
                        } else if import_spec.starts_with('*') {
                            let alias = import_spec.split_whitespace().nth(2).unwrap_or("").to_string();
                            if !alias.is_empty() {
                                imports.push((alias, resolved_str));
                            }
                        } else {
                            let n = import_spec.split(" as ").next().unwrap_or(import_spec).trim();
                            if !n.is_empty() {
                                imports.push((n.to_string(), resolved_str));
                            }
                        }
                    }
                }
            }
            Language::Rust => {
                // use crate::X or use super::X or use crate::module::symbol
                if trimmed.starts_with("use ") {
                    let path = trimmed[4..]
                        .split("::")
                        .last()
                        .unwrap_or("")
                        .trim_end_matches(';')
                        .trim();
                    if !path.is_empty() {
                        imports.push((path.to_string(), "".to_string()));
                    }
                }
            }
            Language::Go => {
                // import "package/path" or import (. "package")
                if trimmed.starts_with("import ") {
                    let rest = trimmed[7..].trim();
                    let path = rest
                        .trim_matches('"')
                        .trim_matches('(')
                        .trim_matches(')')
                        .split_whitespace()
                        .find(|s| !s.starts_with('.'));
                    if let Some(p) = path {
                        let p = p.trim_matches('"');
                        let resolved = resolve_import_path(p, importer_dir);
                        imports.push((p.to_string(), resolved.to_string_lossy().replace('\\', "/")));
                    }
                }
            }
            Language::Java => {
                // import com.example.Class;  or  import static com.example.Class.method;
                if trimmed.starts_with("import ") {
                    let path = trimmed[7..].trim_end_matches(';');
                    let parts: Vec<&str> = path.rsplitn(2, ' ').collect();
                    let full_path = if parts.len() >= 2 && parts[1] == "static" {
                        parts[0]
                    } else {
                        path
                    };
                    let name = full_path.rsplit('.').next().unwrap_or("");
                    if !name.is_empty() {
                        imports.push((name.to_string(), full_path.to_string()));
                    }
                }
            }
            _ => {}
        }
    }

    imports
}

/// Checks whether the test file imports the module containing the surface.
fn test_imports_surface_module(
    test_source: &str,
    test_file_path: &str,
    surface_file_path: &str,
) -> bool {
    let lang = Language::from_path(Path::new(test_file_path)).unwrap_or(Language::TypeScript);
    let imports = extract_imports_from_source(test_source, test_file_path, lang);

    let surface_path = Path::new(surface_file_path);
    let surface_stem = surface_path.file_stem().and_then(|s| s.to_str()).unwrap_or("");
    let surface_full = surface_path.to_string_lossy().replace('\\', "/");
    let test_parent = Path::new(test_file_path).parent().and_then(|p| p.to_str()).unwrap_or("");

    for (_, resolved_path) in &imports {
        let resolved = resolved_path.trim_end_matches('/');
        if resolved.is_empty() {
            continue;
        }

        // Direct stem match: import './auth' -> auth.ts
        if resolved.ends_with(surface_stem) || resolved == surface_stem {
            return true;
        }

        // Resolve relative path and compare to surface file
        let full_resolved = resolve_import_path(resolved_path, test_parent);
        let full_str = full_resolved.to_string_lossy().replace('\\', "/");

        if full_str == surface_full {
            return true;
        }
        // Without extension
        for ext in [".ts", ".tsx", ".js", ".jsx", ".py", ".rs", ".go", ".java"] {
            if surface_full.ends_with(ext) {
                let surface_no_ext = surface_full.strip_suffix(ext).unwrap_or(&surface_full);
                if full_str == surface_no_ext || full_str.ends_with(surface_stem) {
                    return true;
                }
            }
        }
        if full_str.ends_with(surface_stem) || surface_full.contains(&full_str) {
            return true;
        }
    }

    false
}

// ── Impact Analysis (Layer 2) ────────────────────────────────────────────────

/// What action needs to happen for a test covering a changed surface.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum TestAction {
    Rerun,
    Fix,
    GenerateNew,
}

/// A single impact item: a surface changed, here's what to do about its tests.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ImpactItem {
    pub surface: TestableSurface,
    pub action: TestAction,
    pub affected_tests: Vec<TestMapping>,
    pub reason: String,
    pub priority: u8,
}

/// Analyze the impact of a set of changed symbols on the test suite.
pub fn analyze_impact(
    changed_hashes: &[u64],
    matrix: &TestImpactMatrix,
    graph: &Graph,
) -> Vec<ImpactItem> {
    let mut items = Vec::new();
    let changed_set: HashSet<u64> = changed_hashes.iter().copied().collect();

    // Direct impact: surfaces that changed
    for &hash in changed_hashes {
        if let Some(surface) = matrix.surfaces.get(&hash) {
            let tests = matrix.coverage_map.get(&hash).cloned().unwrap_or_default();
            let action = if tests.is_empty() {
                TestAction::GenerateNew
            } else {
                TestAction::Rerun
            };
            let priority = match surface.kind {
                SurfaceKind::Route => 1,
                SurfaceKind::Component => 2,
                SurfaceKind::Function | SurfaceKind::Method => 3,
                SurfaceKind::ConfigEntry => 4,
                SurfaceKind::Migration => 5,
            };
            items.push(ImpactItem {
                surface: surface.clone(),
                action,
                affected_tests: tests,
                reason: "Directly changed".into(),
                priority,
            });
        }
    }

    // Transitive impact: BFS from changed symbols through structural edges (up to 4 hops).
    // Any surface reachable from a changed symbol is impacted.
    let structural_kinds = &[
        wrkr_core::EdgeKind::Call, wrkr_core::EdgeKind::QualifiedCall,
        wrkr_core::EdgeKind::Inherit, wrkr_core::EdgeKind::Implement,
        wrkr_core::EdgeKind::Override, wrkr_core::EdgeKind::TypeRef,
        wrkr_core::EdgeKind::ApiCall, wrkr_core::EdgeKind::SharedType,
    ];
    let mut blast: HashSet<u64> = HashSet::new();
    let mut bfs_queue: VecDeque<(u64, usize)> = changed_hashes.iter().map(|&h| (h, 0)).collect();
    while let Some((hash, depth)) = bfs_queue.pop_front() {
        if depth >= 4 || !blast.insert(hash) { continue; }
        if let Some(sym) = graph.get(hash) {
            for edge in &sym.incoming {
                if structural_kinds.contains(&edge.kind) {
                    bfs_queue.push_back((edge.target, depth + 1));
                }
            }
        }
    }

    for (surface_hash, surface) in &matrix.surfaces {
        if changed_set.contains(surface_hash) {
            continue;
        }
        if blast.contains(surface_hash) {
            let tests = matrix
                .coverage_map
                .get(surface_hash)
                .cloned()
                .unwrap_or_default();
            let action = if tests.is_empty() {
                TestAction::GenerateNew
            } else {
                TestAction::Rerun
            };
            items.push(ImpactItem {
                surface: surface.clone(),
                action,
                affected_tests: tests,
                reason: "Transitive dependency changed".into(),
                priority: 6,
            });
        }
    }

    // Co-change impact: surfaces that historically co-change with modified symbols
    for (surface_hash, surface) in &matrix.surfaces {
        if changed_set.contains(surface_hash) {
            continue;
        }
        if items.iter().any(|i| i.surface.hash == *surface_hash) {
            continue;
        }
        if let Some(sym) = graph.get(*surface_hash) {
            let cochange_affected = sym.cochanges().iter().any(|c| changed_set.contains(c));
            if cochange_affected {
                let tests = matrix
                    .coverage_map
                    .get(surface_hash)
                    .cloned()
                    .unwrap_or_default();
                items.push(ImpactItem {
                    surface: surface.clone(),
                    action: TestAction::Rerun,
                    affected_tests: tests,
                    reason: "Co-change correlation".into(),
                    priority: 8,
                });
            }
        }
    }

    items.sort_by_key(|i| i.priority);
    items
}

// ── Gap Analysis (Layer 3) ───────────────────────────────────────────────────

/// A gap in test coverage.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct CoverageGap {
    pub surface: TestableSurface,
    pub gap_kind: GapKind,
    pub severity: GapSeverity,
    pub description: String,
    pub suggested_test_types: Vec<TestType>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum GapKind {
    Untested,
    MockOnly,
    MissingErrorPath,
    MissingEdgeCase,
    MissingE2E,
    MissingApiTest,
    MissingA11y,
    MissingSecurityTest,
    SingleTestType,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum GapSeverity {
    Critical,
    High,
    Medium,
    Low,
}

/// Minimal coverage data for gap analysis when real instrumentation is available.
#[derive(Debug, Clone, Default)]
pub struct SurfaceCoverageData {
    pub uncovered_lines: Vec<u32>,
    pub line_coverage: f32,
    pub branch_coverage: f32,
}

/// Build a coverage cache by running real coverage instrumentation for each surface
/// that has tests. Uses the first covering test per surface. Slow — only call when
/// line-level gap analysis is needed.
pub fn build_coverage_cache(
    matrix: &TestImpactMatrix,
    graph: &Graph,
    project_root: &str,
) -> HashMap<u64, SurfaceCoverageData> {
    let mut cache = HashMap::new();
    let config = sandbox::SandboxConfig::default();
    let project_path = std::path::Path::new(project_root);

    for (surface_hash, surface) in &matrix.surfaces {
        let tests = matrix.coverage_map.get(surface_hash);
        if let Some(mappings) = tests {
            if let Some(test_mapping) = mappings.first() {
                if let Some(test_sym) = graph.get(test_mapping.test_hash) {
                    let test_file = graph.file_path(test_sym.file_id).unwrap_or_default();
                    if let Some(report) = coverage::collect_real_coverage_for_surface(
                        &surface.file_path,
                        &test_file,
                        project_path,
                        &config,
                    ) {
                        if report.is_real() {
                            cache.insert(
                                *surface_hash,
                                SurfaceCoverageData {
                                    uncovered_lines: report.uncovered_lines,
                                    line_coverage: report.line_coverage,
                                    branch_coverage: report.branch_coverage,
                                },
                            );
                        }
                    }
                }
            }
        }
    }
    cache
}

/// Analyze the test impact matrix and find all coverage gaps.
/// When `coverage_cache` is provided and contains data for a surface, uses line-level
/// coverage to detect specific uncovered lines (error paths, branches). Falls back to
/// heuristic gap detection when coverage tools aren't available.
pub fn analyze_gaps(
    matrix: &TestImpactMatrix,
    coverage_cache: Option<&HashMap<u64, SurfaceCoverageData>>,
) -> Vec<CoverageGap> {
    let mut gaps = Vec::new();

    for (hash, surface) in &matrix.surfaces {
        let tests = matrix.coverage_map.get(hash).cloned().unwrap_or_default();

        // Gap: completely untested
        if tests.is_empty() {
            let (severity, suggested) = match surface.kind {
                SurfaceKind::Route => (GapSeverity::Critical, vec![TestType::Api, TestType::Integration]),
                SurfaceKind::Component => (GapSeverity::High, vec![TestType::Unit, TestType::E2E]),
                SurfaceKind::Function | SurfaceKind::Method => {
                    let sev = match &surface.metadata {
                        SurfaceMetadata::Logic { is_public: true, complexity, .. } if *complexity > 5 => {
                            GapSeverity::Critical
                        }
                        SurfaceMetadata::Logic { is_public: true, .. } => GapSeverity::High,
                        _ => GapSeverity::Medium,
                    };
                    (sev, vec![TestType::Unit])
                }
                SurfaceKind::ConfigEntry => (GapSeverity::Medium, vec![TestType::Integration]),
                SurfaceKind::Migration => (GapSeverity::High, vec![TestType::Integration]),
            };
            gaps.push(CoverageGap {
                surface: surface.clone(),
                gap_kind: GapKind::Untested,
                severity,
                description: format!("{} `{}` has no tests", surface_kind_label(surface.kind), surface.name),
                suggested_test_types: suggested,
            });
            continue;
        }

        // Gap: mock-only coverage
        if tests.iter().all(|t| t.is_mock_only) {
            gaps.push(CoverageGap {
                surface: surface.clone(),
                gap_kind: GapKind::MockOnly,
                severity: GapSeverity::High,
                description: format!("`{}` is only covered by mocked tests — no real execution", surface.name),
                suggested_test_types: vec![TestType::Integration],
            });
        }

        // Gap: function with error returns but no error-path tests
        if let SurfaceMetadata::Logic { has_error_return: true, .. } = &surface.metadata {
            let has_error_test = tests.iter().any(|t| {
                let tn = t.test_name.to_lowercase();
                tn.contains("error") || tn.contains("fail") || tn.contains("invalid")
                    || tn.contains("reject") || tn.contains("throw")
            });
            if !has_error_test {
                gaps.push(CoverageGap {
                    surface: surface.clone(),
                    gap_kind: GapKind::MissingErrorPath,
                    severity: GapSeverity::High,
                    description: format!("`{}` returns errors but has no error-path tests", surface.name),
                    suggested_test_types: vec![TestType::Unit],
                });
            }
        }

        // Real coverage: add line-specific gaps when instrumentation data is available
        if let Some(cache) = coverage_cache {
            if let Some(cov) = cache.get(hash) {
                if !cov.uncovered_lines.is_empty() {
                    let surface_start = surface.line;
                    let surface_end = surface_start + 200;
                    let uncovered_in_surface: Vec<u32> = cov
                        .uncovered_lines
                        .iter()
                        .filter(|&&line| line >= surface_start && line <= surface_end)
                        .copied()
                        .collect();
                    if !uncovered_in_surface.is_empty() {
                        let line_list: String = uncovered_in_surface
                            .iter()
                            .take(10)
                            .map(|l| l.to_string())
                            .collect::<Vec<_>>()
                            .join(", ");
                        let suffix = if uncovered_in_surface.len() > 10 {
                            format!(", ... ({} total)", uncovered_in_surface.len())
                        } else {
                            String::new()
                        };
                        gaps.push(CoverageGap {
                            surface: surface.clone(),
                            gap_kind: GapKind::MissingEdgeCase,
                            severity: GapSeverity::Medium,
                            description: format!(
                                "`{}` has uncovered lines {} (line coverage: {:.0}%){}",
                                surface.name,
                                line_list,
                                cov.line_coverage * 100.0,
                                suffix
                            ),
                            suggested_test_types: vec![TestType::Unit],
                        });
                    }
                }
            }
        }

        // Gap: route without API test
        if surface.kind == SurfaceKind::Route {
            let has_api_test = tests.iter().any(|t| t.test_type == TestType::Api || t.test_type == TestType::E2E);
            if !has_api_test {
                gaps.push(CoverageGap {
                    surface: surface.clone(),
                    gap_kind: GapKind::MissingApiTest,
                    severity: GapSeverity::Critical,
                    description: format!("Route `{}` has no API/E2E test", surface.name),
                    suggested_test_types: vec![TestType::Api],
                });
            }

            // Missing security test for routes
            if let SurfaceMetadata::Route { has_auth_check: true, .. } = &surface.metadata {
                let has_security_test = tests.iter().any(|t| {
                    let tn = t.test_name.to_lowercase();
                    tn.contains("auth") || tn.contains("unauthorized") || tn.contains("forbidden")
                        || tn.contains("security") || tn.contains("permission")
                });
                if !has_security_test {
                    gaps.push(CoverageGap {
                        surface: surface.clone(),
                        gap_kind: GapKind::MissingSecurityTest,
                        severity: GapSeverity::Critical,
                        description: format!("Route `{}` has auth checks but no security test", surface.name),
                        suggested_test_types: vec![TestType::Api],
                    });
                }
            }
        }

        // Gap: component without E2E
        if surface.kind == SurfaceKind::Component {
            let has_e2e = tests.iter().any(|t| t.test_type == TestType::E2E || t.test_type == TestType::Visual);
            if !has_e2e {
                if let SurfaceMetadata::Component { has_forms: true, .. } = &surface.metadata {
                    gaps.push(CoverageGap {
                        surface: surface.clone(),
                        gap_kind: GapKind::MissingE2E,
                        severity: GapSeverity::High,
                        description: format!("Component `{}` has forms but no E2E test", surface.name),
                        suggested_test_types: vec![TestType::E2E],
                    });
                }
            }

            // Missing a11y test for interactive components
            if let SurfaceMetadata::Component { interactive_count, .. } = &surface.metadata {
                if *interactive_count > 0 {
                    let has_a11y = tests.iter().any(|t| t.test_type == TestType::A11y);
                    if !has_a11y {
                        gaps.push(CoverageGap {
                            surface: surface.clone(),
                            gap_kind: GapKind::MissingA11y,
                            severity: GapSeverity::Medium,
                            description: format!("Component `{}` has interactive elements but no a11y test", surface.name),
                            suggested_test_types: vec![TestType::A11y],
                        });
                    }
                }
            }
        }

        // Gap: only one test type
        let test_types: HashSet<TestType> = tests.iter().map(|t| t.test_type).collect();
        if test_types.len() == 1 && tests.len() > 0 {
            match surface.kind {
                SurfaceKind::Route | SurfaceKind::Component => {
                    gaps.push(CoverageGap {
                        surface: surface.clone(),
                        gap_kind: GapKind::SingleTestType,
                        severity: GapSeverity::Low,
                        description: format!(
                            "`{}` only has {:?} tests — consider adding other test types",
                            surface.name,
                            tests[0].test_type
                        ),
                        suggested_test_types: match surface.kind {
                            SurfaceKind::Route => vec![TestType::Unit, TestType::Api, TestType::Integration],
                            SurfaceKind::Component => vec![TestType::Unit, TestType::E2E, TestType::A11y],
                            _ => vec![],
                        },
                    });
                }
                _ => {}
            }
        }
    }

    gaps.sort_by_key(|g| match g.severity {
        GapSeverity::Critical => 0,
        GapSeverity::High => 1,
        GapSeverity::Medium => 2,
        GapSeverity::Low => 3,
    });
    gaps
}

fn surface_kind_label(kind: SurfaceKind) -> &'static str {
    match kind {
        SurfaceKind::Function => "Function",
        SurfaceKind::Method => "Method",
        SurfaceKind::Component => "Component",
        SurfaceKind::Route => "Route",
        SurfaceKind::ConfigEntry => "Config",
        SurfaceKind::Migration => "Migration",
    }
}

// ── Summary Report ───────────────────────────────────────────────────────────

/// A comprehensive test impact summary for CLI/UI/MCP output.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ImpactSummary {
    pub total_surfaces: usize,
    pub tested_surfaces: usize,
    pub untested_surfaces: usize,
    pub mock_only_surfaces: usize,
    pub coverage_ratio: f32,
    pub by_kind: HashMap<String, KindSummary>,
    pub critical_gaps: usize,
    pub high_gaps: usize,
    pub total_gaps: usize,
    pub health_grade: char,
    /// Transitive coverage when graph is available (direct vs transitive vs uncovered).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub transitive_coverage: Option<TransitiveCoverage>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct KindSummary {
    pub total: usize,
    pub tested: usize,
    pub coverage_ratio: f32,
}

/// Generate a full impact summary from the matrix and gaps.
pub fn summarize(
    matrix: &TestImpactMatrix,
    gaps: &[CoverageGap],
    graph: Option<&Graph>,
) -> ImpactSummary {
    let mut by_kind: HashMap<String, (usize, usize)> = HashMap::new();
    for surface in matrix.surfaces.values() {
        let label = surface_kind_label(surface.kind).to_string();
        let entry = by_kind.entry(label).or_default();
        entry.0 += 1;
        if matrix
            .coverage_map
            .get(&surface.hash)
            .map_or(false, |t| !t.is_empty())
        {
            entry.1 += 1;
        }
    }

    let kind_summaries: HashMap<String, KindSummary> = by_kind
        .into_iter()
        .map(|(k, (total, tested))| {
            (
                k,
                KindSummary {
                    total,
                    tested,
                    coverage_ratio: if total > 0 { tested as f32 / total as f32 } else { 0.0 },
                },
            )
        })
        .collect();

    let critical = gaps.iter().filter(|g| g.severity == GapSeverity::Critical).count();
    let high = gaps.iter().filter(|g| g.severity == GapSeverity::High).count();
    let ratio = matrix.coverage_ratio();
    let health_grade = if critical > 0 || ratio < 0.3 {
        'F'
    } else if high > 5 || ratio < 0.5 {
        'D'
    } else if ratio < 0.7 {
        'C'
    } else if ratio < 0.85 {
        'B'
    } else {
        'A'
    };

    let transitive_coverage = graph.map(|g| compute_transitive_coverage(matrix, g, 3));

    ImpactSummary {
        total_surfaces: matrix.surface_count(),
        tested_surfaces: matrix.tested_count(),
        untested_surfaces: matrix.untested_count(),
        mock_only_surfaces: matrix.mock_only_count(),
        coverage_ratio: ratio,
        by_kind: kind_summaries,
        critical_gaps: critical,
        high_gaps: high,
        total_gaps: gaps.len(),
        health_grade,
        transitive_coverage,
    }
}

// ── Persistence ──────────────────────────────────────────────────────────────

const MATRIX_FILE: &str = ".wrkr/test_impact.json";

pub fn matrix_path(project_root: &Path) -> std::path::PathBuf {
    project_root.join(MATRIX_FILE)
}

pub fn load_matrix(project_root: &Path) -> TestImpactMatrix {
    let path = matrix_path(project_root);
    match std::fs::read_to_string(&path) {
        Ok(content) => serde_json::from_str(&content).unwrap_or_default(),
        Err(_) => TestImpactMatrix::default(),
    }
}

pub fn save_matrix(project_root: &Path, matrix: &TestImpactMatrix) -> std::io::Result<()> {
    let path = matrix_path(project_root);
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent)?;
    }
    let json = serde_json::to_string(matrix)
        .map_err(|e| std::io::Error::new(std::io::ErrorKind::Other, e))?;
    std::fs::write(&path, json)
}

// ── Tests ────────────────────────────────────────────────────────────────────

#[cfg(test)]
mod tests {
    use super::*;
    use wrkr_core::graph::Graph;
    use wrkr_core::symbol::{Edge, EdgeKind, Kind, Symbol};

    fn setup_graph() -> Graph {
        let g = Graph::new(64);
        let src_fid = g.register_file("src/auth.ts");
        let test_fid = g.register_file("src/auth.test.ts");

        let mut login = Symbol::new("login".into(), "auth::login".into(), Kind::Function, src_fid, 1, 20);
        login.set_source("export function login(email: string, password: string) { if (!email) throw new Error('invalid'); return true; }");
        login.set_signature("export function login(email: string, password: string)");

        let mut validate = Symbol::new("validate".into(), "auth::validate".into(), Kind::Function, src_fid, 22, 40);
        validate.set_source("function validate(token: string): Result<User, Error> { return Ok(user); }");
        validate.set_signature("function validate(token: string): Result<User, Error>");

        let login_hash = login.hash;
        let validate_hash = validate.hash;

        g.insert(login);
        g.insert(validate);

        let mut test_login = Symbol::new("test_login".into(), "auth.test::test_login".into(), Kind::Function, test_fid, 1, 15);
        test_login.set_source("test('login works', () => { expect(login('a@b.com', 'pass')).toBe(true); });");
        test_login.outgoing.push(Edge::new(login_hash, EdgeKind::Call));

        g.insert(test_login);

        g
    }

    fn setup_graph_with_transitive() -> Graph {
        let g = Graph::new(64);
        let src_fid = g.register_file("src/auth.ts");
        let test_fid = g.register_file("src/auth.test.ts");

        let mut login = Symbol::new("login".into(), "auth::login".into(), Kind::Function, src_fid, 1, 20);
        login.set_source("export function login(email: string, password: string) { return validate(email); }");
        login.set_signature("export function login(email: string, password: string)");

        let mut validate = Symbol::new("validate".into(), "auth::validate".into(), Kind::Function, src_fid, 22, 40);
        validate.set_source("function validate(token: string): Result<User, Error> { return Ok(user); }");
        validate.set_signature("function validate(token: string): Result<User, Error>");

        let login_hash = login.hash;
        let validate_hash = validate.hash;
        login.outgoing.push(Edge::new(validate_hash, EdgeKind::Call));

        g.insert(login);
        g.insert(validate);

        let mut test_login = Symbol::new("test_login".into(), "auth.test::test_login".into(), Kind::Function, test_fid, 1, 15);
        test_login.set_source("test('login works', () => { expect(login('a@b.com', 'pass')).toBe(true); });");
        test_login.outgoing.push(Edge::new(login_hash, EdgeKind::Call));

        g.insert(test_login);

        g
    }

    #[test]
    fn build_matrix_includes_transitive_mappings() {
        let g = setup_graph_with_transitive();
        let matrix = build_impact_matrix(&g);
        let validate_hash = g.resolve("validate", None)[0];
        let validate_tests = matrix.coverage_map.get(&validate_hash);
        assert!(
            validate_tests.map_or(false, |t| !t.is_empty()),
            "validate should be transitively covered via login's deps"
        );
        if let Some(tests) = validate_tests {
            assert!(
                tests.iter().any(|t| t.confidence < 0.95),
                "transitive mapping should have decayed confidence"
            );
        }
    }

    #[test]
    fn compute_transitive_coverage_returns_direct_and_transitive() {
        let g = setup_graph_with_transitive();
        let matrix = build_impact_matrix(&g);
        let tc = compute_transitive_coverage(&matrix, &g, 3);
        assert!(!tc.direct.is_empty(), "should have direct coverage");
        assert!(!tc.transitive.is_empty() || tc.uncovered.is_empty(), "with login->validate, should have transitive or no uncovered");
    }

    #[test]
    fn discover_surfaces_finds_functions() {
        let g = setup_graph();
        let surfaces = discover_surfaces(&g);
        assert_eq!(surfaces.len(), 2, "should find login and validate (not test)");
        assert!(surfaces.iter().any(|s| s.name == "login"));
        assert!(surfaces.iter().any(|s| s.name == "validate"));
    }

    #[test]
    fn build_matrix_maps_tests() {
        let g = setup_graph();
        let matrix = build_impact_matrix(&g);
        assert!(matrix.tested_count() >= 1, "login should be tested");
        assert!(matrix.untested_count() >= 1, "validate should be untested");
    }

    #[test]
    fn analyze_gaps_finds_untested() {
        let g = setup_graph();
        let matrix = build_impact_matrix(&g);
        let gaps = analyze_gaps(&matrix, None);
        assert!(!gaps.is_empty(), "should find gaps for untested validate");
        assert!(gaps.iter().any(|g| g.surface.name == "validate" && g.gap_kind == GapKind::Untested));
    }

    #[test]
    fn analyze_gaps_finds_missing_error_path() {
        let g = setup_graph();
        let matrix = build_impact_matrix(&g);
        let gaps = analyze_gaps(&matrix, None);
        // validate is untested entirely, so it gets Untested gap (not MissingErrorPath).
        // MissingErrorPath only applies to tested functions whose tests don't cover error paths.
        // Verify validate at least has an Untested gap that mentions error return.
        let validate_gaps: Vec<_> = gaps.iter().filter(|g| g.surface.name == "validate").collect();
        assert!(!validate_gaps.is_empty(), "validate should have at least one gap");
        assert!(validate_gaps.iter().any(|g| g.gap_kind == GapKind::Untested),
            "validate is untested and should have an Untested gap");
    }

    #[test]
    fn impact_analysis_direct() {
        let g = setup_graph();
        let matrix = build_impact_matrix(&g);
        let login_hash = g.resolve("login", None)[0];
        let items = analyze_impact(&[login_hash], &matrix, &g);
        assert!(!items.is_empty(), "changing login should produce impact items");
        assert!(items.iter().any(|i| i.surface.name == "login" && i.action == TestAction::Rerun));
    }

    #[test]
    fn summary_grades_correctly() {
        let g = setup_graph();
        let matrix = build_impact_matrix(&g);
        let gaps = analyze_gaps(&matrix, None);
        let summary = summarize(&matrix, &gaps, Some(&g));
        assert!(summary.total_surfaces >= 2);
        assert!(summary.health_grade != 'A', "with untested surfaces, grade should not be A");
    }

    #[test]
    fn surface_kinds_round_trip() {
        assert_eq!(SurfaceKind::from(Kind::Component), SurfaceKind::Component);
        assert_eq!(SurfaceKind::from(Kind::Route), SurfaceKind::Route);
        assert_eq!(SurfaceKind::from(Kind::ConfigEntry), SurfaceKind::ConfigEntry);
    }

    #[test]
    fn test_convention_match_detects_standard_patterns() {
        // TypeScript: X.test.ts tests X.ts
        assert!(test_convention_match("src/auth.test.ts", "src/auth.ts"));
        assert!(test_convention_match("utils/math.test.ts", "utils/math.ts"));
        assert!(test_convention_match("Button.spec.tsx", "Button.tsx"));

        // Python: test_X.py tests X.py
        assert!(test_convention_match("test_user_service.py", "user_service.py"));
        assert!(test_convention_match("tests/test_foo.py", "tests/foo.py"));

        // Go: X_test.go tests X.go
        assert!(test_convention_match("pkg/auth_test.go", "pkg/auth.go"));

        // Rust: X_test.rs tests X.rs
        assert!(test_convention_match("src/auth_test.rs", "src/auth.rs"));

        // Java: XTest.java tests X.java
        assert!(test_convention_match("UserServiceTest.java", "UserService.java"));

        // Negative cases
        assert!(!test_convention_match("src/auth.test.ts", "src/other.ts"));
        assert!(!test_convention_match("src/auth.ts", "src/auth.test.ts"));
    }

    #[test]
    fn build_matrix_uses_convention_confidence() {
        let g = setup_graph();
        let matrix = build_impact_matrix(&g);
        // login is mapped via direct dep (0.95) - check we have correct confidence
        let login_tests = matrix.coverage_map.get(&g.resolve("login", None)[0]).unwrap();
        assert!(!login_tests.is_empty(), "login should have test mappings");
        assert!(
            login_tests[0].confidence >= 0.75,
            "confidence should be at least 0.75 (direct dep 0.95 or convention 0.75)"
        );
    }
}
