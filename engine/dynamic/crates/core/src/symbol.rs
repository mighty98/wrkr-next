use flate2::read::ZlibDecoder;
use flate2::write::ZlibEncoder;
use flate2::Compression;
use serde::{Deserialize, Serialize};
use std::io::{Read, Write};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[repr(u8)]
pub enum Kind {
    Function = 0,
    Method = 1,
    Class = 2,
    Variable = 3,
    Constant = 4,
    Module = 5,
    Interface = 6,
    TypeAlias = 7,
    Decorator = 8,
    Property = 9,
    Struct = 10,
    Enum = 11,
    Trait = 12,
    Impl = 13,
    Component = 14,
    Route = 15,
    ConfigEntry = 16,
    Migration = 17,
    StyleRule = 18,
    Test = 19,
}

impl Kind {
    /// True if this kind represents a testable surface beyond pure logic.
    pub fn is_testable_surface(&self) -> bool {
        matches!(
            self,
            Kind::Function
                | Kind::Method
                | Kind::Component
                | Kind::Route
                | Kind::ConfigEntry
                | Kind::Migration
        )
    }

    /// True if this kind represents a UI/visual surface.
    pub fn is_ui_surface(&self) -> bool {
        matches!(self, Kind::Component | Kind::StyleRule)
    }

    /// True if this kind represents an API surface.
    pub fn is_api_surface(&self) -> bool {
        matches!(self, Kind::Route)
    }

    /// True if this kind represents a test function.
    pub fn is_test(&self) -> bool {
        matches!(self, Kind::Test)
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[repr(u8)]
pub enum Health {
    Stable = 0,
    Volatile = 1,
    Fragile = 2,
    Deprecated = 3,
    New = 4,
}

/// Security and code-quality annotations attached at parse/index time.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub enum Annotation {
    Unsafe,
    HardcodedSecret { pattern: String },
    SqlInjection,
    VulnerableDep { cve: String, severity: String, package: String },
    /// Proof engine result: state, crash count, invariant count, violation count.
    ProofResult { state: String, crashes: u32, invariants: u32, violations: u32 },
    /// UI component metadata (props, interactive elements, forms).
    ComponentMeta(ComponentMeta),
    /// API route metadata (method, path, params, branches).
    RouteMeta(RouteMeta),
    /// Configuration entry metadata (env key, default value, type).
    ConfigMeta(ConfigMeta),
    /// Test function metadata — framework, kind, and the subject name being tested.
    TestMeta(TestMeta),
    /// Dataflow taint summary pre-computed during indexing.
    TaintSummary { cwes: Vec<String>, sinks: Vec<String>, sanitized: bool },
}

/// Metadata for a test function detected by AST analysis.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct TestMeta {
    /// The test framework: "rust-builtin", "pytest", "jest", "vitest", "go-testing", "junit", etc.
    pub framework: String,
    /// The name of the subject function/symbol this test targets (inferred from naming or call graph).
    pub subject_name: Option<String>,
}

/// Metadata for a UI component (React, Vue, Svelte, etc.).
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ComponentMeta {
    pub props: Vec<PropInfo>,
    pub has_forms: bool,
    pub has_navigation: bool,
    pub interactive_element_count: u16,
    pub framework: String,
}

/// A single component prop.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct PropInfo {
    pub name: String,
    pub prop_type: String,
    pub required: bool,
}

/// Metadata for an API route.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct RouteMeta {
    pub method: String,
    pub path: String,
    pub params: Vec<RouteParam>,
    pub branch_count: u16,
    pub framework: String,
}

/// A single route parameter.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct RouteParam {
    pub name: String,
    pub location: String,
    pub param_type: String,
    pub required: bool,
}

/// Metadata for a configuration entry.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ConfigMeta {
    pub key: String,
    pub default_value: Option<String>,
    pub config_type: String,
    pub source_file: String,
}

/// The kind of relationship between two symbols.
/// Stored on each edge for precise impact analysis and traversal filtering.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[repr(u8)]
pub enum EdgeKind {
    Call = 0,
    QualifiedCall = 1,
    Import = 2,
    Inherit = 3,
    Implement = 4,
    TypeRef = 5,
    Override = 6,
    Test = 7,
    Cochange = 8,
    ApiCall = 9,
    EventEmit = 10,
    SharedType = 11,
    DbAccess = 12,
    Config = 13,
    /// Cross-language HTTP client → server route edge detected by URL pattern matching.
    HttpCall = 14,
}

impl EdgeKind {
    pub fn is_structural(&self) -> bool {
        matches!(self, Self::Inherit | Self::Implement | Self::Override)
    }

    pub fn is_cross_boundary(&self) -> bool {
        matches!(self, Self::ApiCall | Self::EventEmit | Self::SharedType)
    }

    pub fn is_statistical(&self) -> bool {
        matches!(self, Self::Cochange)
    }

    pub fn breaking_weight(&self) -> u8 {
        match self {
            Self::Inherit | Self::Implement | Self::Override => 255,
            Self::Call | Self::QualifiedCall => 200,
            Self::Import | Self::TypeRef => 180,
            Self::ApiCall => 220,
            Self::Test => 150,
            Self::EventEmit | Self::SharedType => 160,
            Self::HttpCall => 210,
            Self::DbAccess | Self::Config => 140,
            Self::Cochange => 80,
        }
    }
}

/// A directed edge from one symbol to another, with type and confidence.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Edge {
    pub target: u64,
    pub kind: EdgeKind,
    pub weight: u8,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cross_repo: Option<u16>,
}

impl Edge {
    pub fn new(target: u64, kind: EdgeKind) -> Self {
        Self { target, kind, weight: kind.breaking_weight(), cross_repo: None }
    }

    pub fn with_weight(target: u64, kind: EdgeKind, weight: u8) -> Self {
        Self { target, kind, weight, cross_repo: None }
    }

    pub fn cross_repo(target: u64, kind: EdgeKind, repo_id: u16) -> Self {
        Self { target, kind, weight: kind.breaking_weight(), cross_repo: Some(repo_id) }
    }
}

impl PartialEq for Edge {
    fn eq(&self, other: &Self) -> bool {
        self.target == other.target && self.kind == other.kind
    }
}

impl Eq for Edge {}

impl std::hash::Hash for Edge {
    fn hash<H: std::hash::Hasher>(&self, state: &mut H) {
        self.target.hash(state);
        self.kind.hash(state);
    }
}

/// How a symbol was discovered during resolution.
/// Drives rendering granularity in the prompt compiler.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
pub enum ResolveSource {
    FileRef,
    LineRef,
    CodeBlock,
    ErrorFrame,
    SymbolRef,
    Semantic,
    GraphExpansion,
    Session,
}

/// Compact, memory-efficient representation of a single code symbol.
///
/// Source code and signatures are stored zlib-compressed and only
/// decompressed on demand. Graph edges are typed Edge structs with
/// kind, weight, and optional cross-repo annotation.
///
/// Typical footprint: 200-400 bytes per symbol vs ~2.6KB traditional.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Symbol {
    pub hash: u64,
    pub name: String,
    pub fqn: String,
    pub kind: Kind,
    pub health: Health,

    pub file_id: u32,
    pub start: u32,
    pub end: u32,

    /// Which repo this symbol belongs to (0 = current/default repo).
    #[serde(default)]
    pub repo_id: u16,

    source: Vec<u8>,
    signature: Vec<u8>,

    /// Typed outgoing edges (this symbol depends on target).
    pub outgoing: Vec<Edge>,
    /// Typed incoming edges (target depends on this symbol).
    pub incoming: Vec<Edge>,

    /// Backward-compat accessors build these on-the-fly from outgoing/incoming.
    /// Stored for serialization compat with existing graph.bin files.
    #[serde(default, skip_serializing)]
    _legacy_deps: Vec<u64>,
    #[serde(default, skip_serializing)]
    _legacy_dependents: Vec<u64>,

    pub annotations: Vec<Annotation>,

    /// For `Kind::Test` symbols: the hash of the implementation symbol this test covers.
    #[serde(default)]
    pub tests_symbol: Option<u64>,

    /// Signature hash for delta detection — changes here mean dependents must revalidate.
    #[serde(default)]
    pub sig_hash: u64,

    pub frequency: f32,
    pub bugs: u16,
    pub modified: i64,
    pub hits: u32,
}

impl Symbol {
    pub fn new(name: String, fqn: String, kind: Kind, file_id: u32, start: u32, end: u32) -> Self {
        let hash = xxhash_rust::xxh3::xxh3_64(fqn.as_bytes());
        Self {
            hash,
            name,
            fqn,
            kind,
            health: Health::New,
            file_id,
            start,
            end,
            repo_id: 0,
            source: Vec::new(),
            signature: Vec::new(),
            outgoing: Vec::new(),
            incoming: Vec::new(),
            _legacy_deps: Vec::new(),
            _legacy_dependents: Vec::new(),
            annotations: Vec::new(),
            tests_symbol: None,
            sig_hash: 0,
            frequency: 0.0,
            bugs: 0,
            modified: 0,
            hits: 0,
        }
    }

    /// Backward-compat: flat list of outgoing target hashes (like the old `deps` field).
    pub fn deps(&self) -> Vec<u64> {
        self.outgoing.iter().filter(|e| !e.kind.is_statistical()).map(|e| e.target).collect()
    }

    /// Backward-compat: flat list of incoming target hashes (like the old `dependents` field).
    pub fn dependents(&self) -> Vec<u64> {
        self.incoming.iter().filter(|e| !e.kind.is_statistical()).map(|e| e.target).collect()
    }

    /// Backward-compat: flat list of cochange target hashes.
    pub fn cochanges(&self) -> Vec<u64> {
        self.outgoing.iter()
            .chain(self.incoming.iter())
            .filter(|e| e.kind == EdgeKind::Cochange)
            .map(|e| e.target)
            .collect()
    }

    /// All outgoing edges of a specific kind.
    pub fn edges_of_kind(&self, kind: EdgeKind) -> impl Iterator<Item = &Edge> {
        self.outgoing.iter().filter(move |e| e.kind == kind)
    }

    /// All cross-repo edges (outgoing).
    pub fn cross_repo_edges(&self) -> impl Iterator<Item = &Edge> {
        self.outgoing.iter().filter(|e| e.cross_repo.is_some())
    }

    /// Update signature hash from current signature bytes.
    pub fn update_sig_hash(&mut self) {
        if self.signature.is_empty() {
            self.sig_hash = 0;
        } else {
            self.sig_hash = xxhash_rust::xxh3::xxh3_64(&self.signature);
        }
    }

    pub fn set_source(&mut self, code: &str) {
        self.source = compress(code.as_bytes());
    }

    pub fn source(&self) -> String {
        if self.source.is_empty() {
            return String::new();
        }
        match decompress(&self.source) {
            Ok(bytes) => String::from_utf8_lossy(&bytes).into_owned(),
            Err(_) => String::new(),
        }
    }

    /// Fast hash of the compressed source bytes for equality comparison without decompression.
    pub fn source_hash(&self) -> u64 {
        xxhash_rust::xxh3::xxh3_64(&self.source)
    }

    pub fn set_signature(&mut self, sig: &str) {
        self.signature = compress(sig.as_bytes());
    }

    pub fn signature(&self) -> String {
        if self.signature.is_empty() {
            return String::new();
        }
        match decompress(&self.signature) {
            Ok(bytes) => String::from_utf8_lossy(&bytes).into_owned(),
            Err(_) => String::new(),
        }
    }

    /// Priority score for context inclusion — higher means more important.
    /// Uses integer arithmetic for deterministic scoring across platforms.
    pub fn priority(&self) -> f32 {
        let mut score: u32 = 100;
        if self.health == Health::Fragile {
            score = score * 25 / 10;
        }
        if self.health == Health::Volatile {
            score = score * 15 / 10;
        }
        if self.bugs > 0 {
            score = score * (10 + self.bugs as u32 * 3) / 10;
        }
        if self.hits > 5 {
            score = score * 14 / 10;
        }
        score as f32 / 100.0
    }

    pub fn footprint(&self) -> usize {
        std::mem::size_of::<Self>()
            + self.source.len()
            + self.signature.len()
            + self.outgoing.len() * std::mem::size_of::<Edge>()
            + self.incoming.len() * std::mem::size_of::<Edge>()
            + self.annotations.len() * std::mem::size_of::<Annotation>()
            + self.name.len()
            + self.fqn.len()
            + if self.tests_symbol.is_some() { 8 } else { 0 }
    }
}

fn compress(data: &[u8]) -> Vec<u8> {
    let mut encoder = ZlibEncoder::new(Vec::new(), Compression::fast());
    if encoder.write_all(data).is_err() {
        return data.to_vec();
    }
    encoder.finish().unwrap_or_else(|_| data.to_vec())
}

fn decompress(data: &[u8]) -> Result<Vec<u8>, std::io::Error> {
    let mut decoder = ZlibDecoder::new(data);
    let mut buf = Vec::new();
    decoder.read_to_end(&mut buf)?;
    Ok(buf)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn roundtrip_source() {
        let mut sym = Symbol::new(
            "authenticate".into(),
            "auth::session::authenticate".into(),
            Kind::Function,
            0,
            10,
            25,
        );
        let code = "fn authenticate(token: &str) -> bool { token.len() > 0 }";
        sym.set_source(code);
        assert_eq!(sym.source(), code);
    }

    #[test]
    fn priority_scoring() {
        let mut sym = Symbol::new("f".into(), "m::f".into(), Kind::Function, 0, 0, 1);
        assert!((sym.priority() - 1.0).abs() < f32::EPSILON);

        sym.health = Health::Fragile;
        sym.bugs = 3;
        assert!(sym.priority() > 4.0);
    }

    #[test]
    fn footprint_is_compact() {
        let mut sym = Symbol::new(
            "process".into(),
            "engine::process".into(),
            Kind::Function,
            1,
            100,
            200,
        );
        sym.set_source("fn process(data: &[u8]) -> Result<Vec<u8>> { Ok(data.to_vec()) }");
        sym.set_signature("fn process(data: &[u8]) -> Result<Vec<u8>>");
        assert!(sym.footprint() < 1000, "symbol should be under 1KB");
    }

    #[test]
    fn typed_edges() {
        let mut sym = Symbol::new("caller".into(), "mod::caller".into(), Kind::Function, 0, 0, 5);
        sym.outgoing.push(Edge::new(100, EdgeKind::Call));
        sym.outgoing.push(Edge::new(200, EdgeKind::Import));
        sym.outgoing.push(Edge::new(300, EdgeKind::Cochange));
        sym.outgoing.push(Edge::cross_repo(400, EdgeKind::ApiCall, 2));

        assert_eq!(sym.deps().len(), 3); // Call, Import, ApiCall (not Cochange)
        assert_eq!(sym.cochanges().len(), 1);
        assert_eq!(sym.cross_repo_edges().count(), 1);
        assert_eq!(sym.edges_of_kind(EdgeKind::Call).count(), 1);
    }

    #[test]
    fn sig_hash_tracks_changes() {
        let mut sym = Symbol::new("f".into(), "m::f".into(), Kind::Function, 0, 0, 1);
        sym.set_signature("fn f(x: i32) -> bool");
        sym.update_sig_hash();
        let hash1 = sym.sig_hash;

        sym.set_signature("fn f(x: i32, y: i32) -> bool");
        sym.update_sig_hash();
        assert_ne!(sym.sig_hash, hash1, "sig hash should change when signature changes");
    }
}
