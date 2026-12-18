use crate::error::{Error, Result};
use crate::intern::StringInterner;
use crate::symbol::{Edge, EdgeKind, Symbol};
use dashmap::DashMap;
use flate2::read::ZlibDecoder;
use flate2::write::ZlibEncoder;
use flate2::Compression;
use parking_lot::RwLock;
use serde::{Deserialize, Serialize};
use std::collections::{HashMap, HashSet, VecDeque};
use std::io::{Read, Write};
use std::path::Path;
use std::sync::atomic::{AtomicU64, AtomicUsize, Ordering};
use std::time::{SystemTime, UNIX_EPOCH};

/// A project dependency parsed from a manifest file.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct DepInfo {
    pub name: String,
    pub version: String,
    pub ecosystem: String,
    pub dev_only: bool,
    /// Relative path to manifest file (e.g. "Cargo.toml") for vuln issue placement.
    #[serde(default)]
    pub manifest_file: Option<String>,
}

/// Metadata for a registered repository in a multi-repo graph.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct RepoInfo {
    pub name: String,
    pub origin: String,
    pub languages: Vec<String>,
}

/// Maps repo_id (u16) to repo metadata. repo_id 0 = current/default repo.
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct RepoRegistry {
    repos: Vec<RepoInfo>,
}

impl RepoRegistry {
    pub fn register(&mut self, name: String, origin: String) -> u16 {
        if let Some(pos) = self.repos.iter().position(|r| r.origin == origin) {
            return (pos + 1) as u16;
        }
        self.repos.push(RepoInfo { name, origin, languages: Vec::new() });
        self.repos.len() as u16
    }

    pub fn get(&self, repo_id: u16) -> Option<&RepoInfo> {
        if repo_id == 0 { return None; }
        self.repos.get((repo_id - 1) as usize)
    }

    pub fn find_by_name(&self, name: &str) -> Option<u16> {
        self.repos.iter().position(|r| r.name == name).map(|i| (i + 1) as u16)
    }

    pub fn all(&self) -> &[RepoInfo] {
        &self.repos
    }

    pub fn len(&self) -> usize {
        self.repos.len()
    }

    pub fn is_empty(&self) -> bool {
        self.repos.is_empty()
    }
}

/// A single graph mutation for write-ahead log persistence.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub enum GraphOp {
    UpsertSymbol(Symbol),
    RemoveSymbol(u64),
    AddEdge { from: u64, to: u64, kind: EdgeKind, weight: u8, cross_repo: Option<u16> },
    RemoveEdge { from: u64, to: u64, kind: EdgeKind },
    RegisterRepo { name: String, origin: String },
}

/// The core in-memory symbol graph.
///
/// All symbol lookups are O(1) via hash. Edges are typed (EdgeKind) with
/// weight and optional cross-repo annotations. Access timestamps drive
/// hot/warm/cold tier eviction under memory pressure.
pub struct Graph {
    budget: usize,
    symbols: DashMap<u64, Symbol>,
    by_name: DashMap<String, Vec<u64>>,
    by_file: DashMap<u32, Vec<u64>>,
    /// FQN suffix index: "Type::method" → [hash1, hash2, ...]
    by_fqn_suffix: DashMap<String, Vec<u64>>,
    files: RwLock<FileTable>,
    accessed: DashMap<u64, i64>,
    used: AtomicUsize,
    dependencies: RwLock<Vec<DepInfo>>,
    registry: RwLock<RepoRegistry>,
    wal: RwLock<Vec<GraphOp>>,
    /// Monotonically increasing counter, incremented on every mutation.
    /// Consumers can compare against their last-seen generation to know if re-analysis is needed.
    generation: AtomicU64,
    /// D1: String interner for deduplicating paths, names, and FQNs.
    interner: StringInterner,
    /// D2: Lazy source cache. When enabled, symbols can have their source
    /// offloaded to this cache and only loaded on-demand. Bounded LRU.
    source_cache: Option<RwLock<SourceCache>>,
}

#[derive(Debug, Default, Serialize, Deserialize)]
struct FileTable {
    to_id: HashMap<String, u32>,
    to_path: HashMap<u32, String>,
    next: u32,
}

impl FileTable {
    fn register(&mut self, path: String) -> u32 {
        if let Some(&id) = self.to_id.get(&path) {
            return id;
        }
        let id = self.next;
        self.next += 1;
        self.to_id.insert(path.clone(), id);
        self.to_path.insert(id, path);
        id
    }

    fn resolve(&self, id: u32) -> Option<&str> {
        self.to_path.get(&id).map(|s| s.as_str())
    }

    fn lookup(&self, path: &str) -> Option<u32> {
        self.to_id.get(path).copied()
    }

    fn remove(&mut self, id: u32) {
        if let Some(path) = self.to_path.remove(&id) {
            self.to_id.remove(&path);
        }
    }

    fn lookup_by_basename(&self, basename: &str) -> Option<u32> {
        for (path, &id) in &self.to_id {
            let name = std::path::Path::new(path)
                .file_name()
                .map(|n| n.to_string_lossy());
            if name.as_deref() == Some(basename) {
                return Some(id);
            }
        }
        None
    }
}

#[derive(Debug, Serialize)]
pub struct Stats {
    pub symbols: usize,
    pub files: usize,
    pub bytes: usize,
    pub budget: usize,
    pub remaining: usize,
}

impl Graph {
    pub fn new(budget_mb: usize) -> Self {
        Self {
            budget: budget_mb * 1024 * 1024,
            symbols: DashMap::new(),
            by_name: DashMap::new(),
            by_file: DashMap::new(),
            by_fqn_suffix: DashMap::new(),
            files: RwLock::new(FileTable::default()),
            accessed: DashMap::new(),
            used: AtomicUsize::new(0),
            dependencies: RwLock::new(Vec::new()),
            registry: RwLock::new(RepoRegistry::default()),
            wal: RwLock::new(Vec::new()),
            generation: AtomicU64::new(0),
            interner: StringInterner::new(),
            source_cache: None,
        }
    }

    /// Enable the lazy source cache with the given capacity (max symbols to cache).
    /// When enabled, `offload_cold_sources` can move source data out of hot symbols.
    pub fn enable_source_cache(&mut self, capacity: usize) {
        self.source_cache = Some(RwLock::new(SourceCache::new(capacity)));
    }

    /// Access the string interner for deduplicating paths/names/FQNs.
    pub fn interner(&self) -> &StringInterner {
        &self.interner
    }

    /// D2: Offload source bytes from cold symbols to the LRU source cache.
    /// After this, only the source_hash remains in memory; source is loaded
    /// from cache on-demand when `source()` is called via `get_source_cached`.
    /// Returns the number of symbols offloaded.
    pub fn offload_cold_sources(&self, max_age_secs: i64) -> usize {
        let cache = match &self.source_cache {
            Some(c) => c,
            None => return 0,
        };

        let now = Self::now();
        let mut offloaded = 0;

        let cold_hashes: Vec<u64> = self.accessed.iter()
            .filter(|r| now - *r.value() > max_age_secs)
            .map(|r| *r.key())
            .collect();

        for hash in cold_hashes {
            if let Some(mut sym) = self.symbols.get_mut(&hash) {
                let source = sym.source();
                if source.len() > 64 {
                    cache.write().put(hash, source);
                    sym.set_source("");
                    offloaded += 1;
                }
            }
        }

        offloaded
    }

    /// Retrieve source for a symbol, checking the lazy cache if the symbol's
    /// source is empty (was offloaded).
    pub fn get_source_cached(&self, hash: u64) -> Option<String> {
        let sym = self.symbols.get(&hash)?;
        let source = sym.source();
        if !source.is_empty() {
            return Some(source);
        }
        if let Some(ref cache) = self.source_cache {
            return cache.write().get(hash);
        }
        None
    }

    /// Current generation counter. Increments on every graph mutation.
    pub fn generation(&self) -> u64 {
        self.generation.load(Ordering::Relaxed)
    }

    /// Number of symbols currently in the graph.
    pub fn symbol_count(&self) -> usize {
        self.symbols.len()
    }

    pub fn register_file(&self, path: &str) -> u32 {
        let interned = self.interner.intern(path);
        self.files.write().register(interned.to_string())
    }

    pub fn file_path(&self, id: u32) -> Option<String> {
        self.files.read().resolve(id).map(|s| s.to_string())
    }

    pub fn file_id(&self, path: &str) -> Option<u32> {
        self.files.read().lookup(path)
    }

    pub fn insert(&self, sym: Symbol) {
        self.generation.fetch_add(1, Ordering::Relaxed);
        let hash = sym.hash;
        let name = sym.name.clone();
        let file_id = sym.file_id;
        let footprint = sym.footprint();

        // Build FQN suffix keys for O(1) qualified resolution.
        // "auth::session::validate" → suffix "session::validate"
        let fqn = &sym.fqn;
        let mut suffix_start = None;
        let mut colons = 0;
        for (i, _) in fqn.rmatch_indices("::") {
            colons += 1;
            if colons == 1 {
                suffix_start = Some(i + 2); // after the first "::" from the right
            }
            if colons == 2 {
                // Take the last two segments: e.g. "Type::method"
                let suffix = &fqn[i + 2..];
                self.by_fqn_suffix.entry(suffix.to_string()).or_default().push(hash);
                break;
            }
        }
        // Also index just "::name" for single-segment matches
        if let Some(pos) = suffix_start {
            let last_seg = &fqn[pos..];
            if !last_seg.is_empty() && colons >= 1 {
                self.by_fqn_suffix.entry(last_seg.to_string()).or_default().push(hash);
            }
        }

        self.used.fetch_add(footprint, Ordering::Relaxed);
        self.symbols.insert(hash, sym);

        self.by_name.entry(name).or_default().push(hash);
        self.by_file.entry(file_id).or_default().push(hash);
        self.touch(hash);
    }

    pub fn get(&self, hash: u64) -> Option<dashmap::mapref::one::Ref<'_, u64, Symbol>> {
        self.touch(hash);
        self.symbols.get(&hash)
    }

    /// Resolve a bare name to matching symbols, preferring those in the given file.
    pub fn resolve(&self, name: &str, context_file: Option<u32>) -> Vec<u64> {
        let hashes = match self.by_name.get(name) {
            Some(h) => h.clone(),
            None => return Vec::new(),
        };

        if let Some(fid) = context_file {
            let mut sorted = hashes.clone();
            sorted.sort_by_key(|h| {
                self.symbols
                    .get(h)
                    .map(|s| if s.file_id == fid { 0u8 } else { 1u8 })
                    .unwrap_or(2)
            });
            sorted
        } else {
            hashes
        }
    }

    /// Symbols in a specific file.
    pub fn symbols_in_file(&self, file_id: u32) -> Vec<u64> {
        self.by_file.get(&file_id).map(|v| v.clone()).unwrap_or_default()
    }

    /// BFS neighborhood traversal — returns the target symbol plus
    /// all symbols reachable within `depth` hops via outgoing and incoming edges.
    pub fn neighborhood(&self, root: u64, depth: usize) -> Vec<u64> {
        let mut visited = HashSet::new();
        let mut queue = VecDeque::new();
        queue.push_back((root, 0usize));

        while let Some((hash, d)) = queue.pop_front() {
            if !visited.insert(hash) || d >= depth {
                continue;
            }
            if let Some(sym) = self.symbols.get(&hash) {
                for edge in &sym.outgoing {
                    queue.push_back((edge.target, d + 1));
                }
                for edge in &sym.incoming {
                    queue.push_back((edge.target, d + 1));
                }
            }
        }

        let now = Self::now();
        for &h in &visited {
            self.accessed.insert(h, now);
        }
        visited.into_iter().collect()
    }

    /// Filtered neighborhood: only follow edges of specified kinds.
    pub fn neighborhood_filtered(&self, root: u64, depth: usize, kinds: &[EdgeKind]) -> Vec<u64> {
        let mut visited = HashSet::new();
        let mut queue = VecDeque::new();
        queue.push_back((root, 0usize));

        while let Some((hash, d)) = queue.pop_front() {
            if !visited.insert(hash) || d >= depth {
                continue;
            }
            if let Some(sym) = self.symbols.get(&hash) {
                for edge in &sym.outgoing {
                    if kinds.contains(&edge.kind) {
                        queue.push_back((edge.target, d + 1));
                    }
                }
                for edge in &sym.incoming {
                    if kinds.contains(&edge.kind) {
                        queue.push_back((edge.target, d + 1));
                    }
                }
            }
        }

        let now = Self::now();
        for &h in &visited {
            self.accessed.insert(h, now);
        }
        visited.into_iter().collect()
    }

    /// Remove a single symbol by hash, cleaning all secondary indexes.
    pub fn remove_symbol(&self, hash: u64) {
        self.generation.fetch_add(1, Ordering::Relaxed);
        if let Some((_, sym)) = self.symbols.remove(&hash) {
            self.used.fetch_sub(sym.footprint(), Ordering::Relaxed);
            if let Some(mut names) = self.by_name.get_mut(&sym.name) {
                names.retain(|h| *h != hash);
            }
            if let Some(mut file_syms) = self.by_file.get_mut(&sym.file_id) {
                file_syms.retain(|h| *h != hash);
            }
            self.clean_fqn_suffix_index(&sym.fqn, hash);
            self.accessed.remove(&hash);
        }
    }

    /// Remove all symbols belonging to a file (used before re-indexing).
    /// Also cleans up the FileTable entry and all secondary indexes.
    pub fn remove_file(&self, file_id: u32) {
        self.generation.fetch_add(1, Ordering::Relaxed);
        if let Some((_, hashes)) = self.by_file.remove(&file_id) {
            for hash in hashes {
                if let Some((_, sym)) = self.symbols.remove(&hash) {
                    self.used.fetch_sub(sym.footprint(), Ordering::Relaxed);
                    if let Some(mut names) = self.by_name.get_mut(&sym.name) {
                        names.retain(|h| *h != hash);
                    }
                    self.clean_fqn_suffix_index(&sym.fqn, hash);
                }
                self.accessed.remove(&hash);
            }
        }
        self.files.write().remove(file_id);
    }

    /// Look up a file ID by basename (e.g. "auth.rs" matches "src/auth.rs").
    pub fn file_id_by_basename(&self, basename: &str) -> Option<u32> {
        self.files.read().lookup_by_basename(basename)
    }

    /// Return a snapshot of all symbols (for building embedding indices, etc).
    pub fn all_symbols(&self) -> Vec<Symbol> {
        self.symbols.iter().map(|r| r.value().clone()).collect()
    }

    /// How many distinct symbols share this name? Used to determine if a
    /// name-based edge is unambiguous (count == 1) or could be a false link.
    pub fn name_count(&self, name: &str) -> usize {
        self.by_name.get(name).map(|v| v.len()).unwrap_or(0)
    }

    /// Store project dependencies parsed from manifest files.
    pub fn set_dependencies(&self, deps: Vec<DepInfo>) {
        *self.dependencies.write() = deps;
    }

    /// Get a snapshot of all project dependencies.
    pub fn dependencies(&self) -> Vec<DepInfo> {
        self.dependencies.read().clone()
    }

    /// Get a mutable reference to a symbol by hash (for adding annotations).
    pub fn get_mut(&self, hash: u64) -> Option<dashmap::mapref::one::RefMut<'_, u64, Symbol>> {
        self.symbols.get_mut(&hash)
    }

    /// Return a snapshot of all (file_id, path) entries.
    pub fn files_snapshot(&self) -> Vec<(u32, String)> {
        let ft = self.files.read();
        ft.to_path.iter().map(|(&id, path)| (id, path.clone())).collect()
    }

    pub fn stats(&self) -> Stats {
        let bytes = self.used.load(Ordering::Relaxed);
        Stats {
            symbols: self.symbols.len(),
            files: self.files.read().to_id.len(),
            bytes,
            budget: self.budget,
            remaining: self.budget.saturating_sub(bytes),
        }
    }

    /// Wire up a typed dependency edge: caller depends on callee.
    /// Adds outgoing edge on caller, incoming edge on callee.
    pub fn add_typed_edge(&self, caller: u64, callee: u64, kind: EdgeKind, weight: u8) {
        if caller == callee {
            return;
        }
        self.generation.fetch_add(1, Ordering::Relaxed);
        let cross_repo = self.detect_cross_repo(caller, callee);
        if let Some(mut sym) = self.symbols.get_mut(&caller) {
            let edge = Edge { target: callee, kind, weight, cross_repo };
            if !sym.outgoing.iter().any(|e| e.target == callee && e.kind == kind) {
                sym.outgoing.push(edge);
            }
        }
        if let Some(mut sym) = self.symbols.get_mut(&callee) {
            let edge = Edge { target: caller, kind, weight, cross_repo };
            if !sym.incoming.iter().any(|e| e.target == caller && e.kind == kind) {
                sym.incoming.push(edge);
            }
        }
    }

    /// Backward-compat: add a Call edge (what the old `add_edge` did).
    pub fn add_edge(&self, caller: u64, callee: u64) {
        self.add_typed_edge(caller, callee, EdgeKind::Call, EdgeKind::Call.breaking_weight());
    }

    /// Wire up a co-change edge (bidirectional).
    pub fn add_cochange(&self, a: u64, b: u64) {
        if a == b {
            return;
        }
        let weight = EdgeKind::Cochange.breaking_weight();
        if let Some(mut sym) = self.symbols.get_mut(&a) {
            let edge = Edge { target: b, kind: EdgeKind::Cochange, weight, cross_repo: None };
            if !sym.outgoing.iter().any(|e| e.target == b && e.kind == EdgeKind::Cochange) {
                sym.outgoing.push(edge);
            }
        }
        if let Some(mut sym) = self.symbols.get_mut(&b) {
            let edge = Edge { target: a, kind: EdgeKind::Cochange, weight, cross_repo: None };
            if !sym.outgoing.iter().any(|e| e.target == a && e.kind == EdgeKind::Cochange) {
                sym.outgoing.push(edge);
            }
        }
    }

    /// Detect if an edge crosses a repo boundary.
    fn detect_cross_repo(&self, from: u64, to: u64) -> Option<u16> {
        let from_repo = self.symbols.get(&from).map(|s| s.repo_id).unwrap_or(0);
        let to_repo = self.symbols.get(&to).map(|s| s.repo_id).unwrap_or(0);
        if from_repo != to_repo && to_repo != 0 {
            Some(to_repo)
        } else if from_repo != to_repo && from_repo != 0 {
            Some(from_repo)
        } else {
            None
        }
    }

    /// Register a repository and return its ID.
    pub fn register_repo(&self, name: String, origin: String) -> u16 {
        self.registry.write().register(name, origin)
    }

    /// Get repo info by ID.
    pub fn repo_info(&self, repo_id: u16) -> Option<RepoInfo> {
        self.registry.read().get(repo_id).cloned()
    }

    /// Find repo ID by name.
    pub fn repo_id_by_name(&self, name: &str) -> Option<u16> {
        self.registry.read().find_by_name(name)
    }

    /// Get all registered repos.
    pub fn repos(&self) -> Vec<(u16, RepoInfo)> {
        let reg = self.registry.read();
        reg.all().iter().enumerate().map(|(i, r)| ((i + 1) as u16, r.clone())).collect()
    }

    /// Get all symbols belonging to a specific repo (0 = default/unassigned).
    pub fn symbols_for_repo(&self, repo_id: u16) -> Vec<u64> {
        self.symbols.iter()
            .filter(|entry| entry.value().repo_id == repo_id)
            .map(|entry| *entry.key())
            .collect()
    }

    /// Get all files belonging to a specific repo by checking symbols in those files.
    pub fn files_for_repo(&self, repo_id: u16) -> Vec<(u32, String)> {
        let mut file_ids: HashSet<u32> = HashSet::new();
        for entry in self.symbols.iter() {
            if entry.value().repo_id == repo_id {
                file_ids.insert(entry.value().file_id);
            }
        }
        let ft = self.files.read();
        file_ids.iter().filter_map(|&fid| ft.resolve(fid).map(|p| (fid, p.to_string()))).collect()
    }

    /// Set repo_id on all symbols whose file path starts with the given prefix.
    pub fn assign_repo_to_prefix(&self, prefix: &str, repo_id: u16) {
        let ft = self.files.read();
        let matching_files: HashSet<u32> = ft.to_path.iter()
            .filter(|(_, path)| path.starts_with(prefix))
            .map(|(&id, _)| id)
            .collect();
        drop(ft);

        for mut entry in self.symbols.iter_mut() {
            if matching_files.contains(&entry.value().file_id) {
                entry.value_mut().repo_id = repo_id;
            }
        }
    }

    /// Record a graph operation to the WAL.
    pub fn wal_push(&self, op: GraphOp) {
        self.wal.write().push(op);
    }

    /// Drain all pending WAL operations (for persistence/sync).
    pub fn wal_drain(&self) -> Vec<GraphOp> {
        std::mem::take(&mut *self.wal.write())
    }

    /// Number of pending WAL operations.
    pub fn wal_len(&self) -> usize {
        self.wal.read().len()
    }

    /// Match HTTP client calls (e.g. "HTTP GET /api/users") to Route symbols
    /// by comparing method + path patterns. Creates HttpCall edges.
    /// Returns the number of edges created.
    pub fn link_http_endpoints(&self, http_refs: &[(u64, String)]) -> usize {
        let mut route_index: Vec<(u64, String, String)> = Vec::new();
        for entry in self.symbols.iter() {
            if entry.value().kind == crate::symbol::Kind::Route {
                for ann in &entry.value().annotations {
                    if let crate::symbol::Annotation::RouteMeta(rm) = ann {
                        route_index.push((entry.value().hash, rm.method.to_uppercase(), rm.path.clone()));
                    }
                }
            }
        }

        let mut linked = 0;
        for (caller_hash, ref_name) in http_refs {
            let parts: Vec<&str> = ref_name.splitn(3, ' ').collect();
            if parts.len() < 3 { continue; }
            let method = parts[1];
            let path = parts[2];

            for (route_hash, route_method, route_path) in &route_index {
                if (route_method == method || route_method == "ANY")
                    && paths_match(path, route_path)
                {
                    self.add_typed_edge(*caller_hash, *route_hash, EdgeKind::HttpCall, 200);
                    linked += 1;
                    break;
                }
            }
        }

        linked
    }

    /// Link raw references to concrete graph edges.
    /// Backward-compat: infers edge kind from `::` in name.
    pub fn link_refs(&self, refs: &[(u64, String)]) -> usize {
        self.link_refs_with_heartbeat(refs, None)
    }

    /// Backward-compat: infers edge kind from `::` in name.
    pub fn link_refs_with_heartbeat(
        &self,
        refs: &[(u64, String)],
        heartbeat: Option<&crate::progress::Heartbeat>,
    ) -> usize {
        let typed: Vec<(u64, String, EdgeKind)> = refs.iter().map(|(h, n)| {
            let kind = if n.contains("::") { EdgeKind::QualifiedCall } else { EdgeKind::Call };
            (*h, n.clone(), kind)
        }).collect();
        self.link_typed_refs(&typed, heartbeat)
    }

    /// Link references with explicit edge kinds from the parser.
    /// Each tuple: (caller_hash, callee_name, edge_kind).
    pub fn link_typed_refs(
        &self,
        refs: &[(u64, String, EdgeKind)],
        heartbeat: Option<&crate::progress::Heartbeat>,
    ) -> usize {
        let mut linked = 0;
        for (i, (caller_hash, callee_name, kind)) in refs.iter().enumerate() {
            let target = if callee_name.contains("::") {
                self.resolve_qualified(callee_name, *caller_hash)
            } else {
                self.resolve_bare(callee_name, *caller_hash)
            };

            if let Some(hash) = target {
                let weight = self.resolution_weight(callee_name, hash, *caller_hash);
                self.add_typed_edge(*caller_hash, hash, *kind, weight);
                linked += 1;
            }

            if let Some(hb) = heartbeat {
                if i % 1024 == 0 {
                    hb.tick();
                    hb.set_counts(i as u64, refs.len() as u64);
                }
            }
        }
        if let Some(hb) = heartbeat {
            hb.tick();
        }
        linked
    }

    /// Compute confidence weight for a resolved reference.
    /// Unique name = high confidence. Ambiguous name + same file = medium. Ambiguous + different file = low.
    fn resolution_weight(&self, callee_name: &str, target: u64, caller: u64) -> u8 {
        let name_count = if callee_name.contains("::") {
            self.by_fqn_suffix.get(callee_name).map(|v| v.len()).unwrap_or(1)
        } else {
            self.name_count(callee_name)
        };

        if name_count <= 1 {
            return 250; // unambiguous
        }

        let same_file = self.symbols.get(&caller)
            .and_then(|c| self.symbols.get(&target).map(|t| c.file_id == t.file_id))
            .unwrap_or(false);

        if same_file { 200 } else { 120 }
    }

    /// Resolve a qualified name like "Type::method" using the FQN suffix index (O(1) lookup).
    fn resolve_qualified(&self, qualified: &str, caller_hash: u64) -> Option<u64> {
        let candidates = self.by_fqn_suffix.get(qualified)?;
        let caller_file = self.symbols.get(&caller_hash).map(|s| s.file_id);

        let mut best: Option<(u64, bool)> = None;
        for &hash in candidates.value() {
            if let Some(sym) = self.symbols.get(&hash) {
                let same_file = caller_file.map_or(false, |fid| sym.file_id == fid);
                match best {
                    None => best = Some((hash, same_file)),
                    Some((_, false)) if same_file => best = Some((hash, true)),
                    _ => {}
                }
            }
        }
        best.map(|(h, _)| h)
    }

    /// Resolve a bare name, preferring same-file matches.
    fn resolve_bare(&self, name: &str, caller_hash: u64) -> Option<u64> {
        let candidates = self.resolve(name, None);
        if candidates.is_empty() { return None; }
        if candidates.len() == 1 { return Some(candidates[0]); }

        let caller_file = self.symbols.get(&caller_hash).map(|s| s.file_id);
        candidates.iter().find(|&&h| {
            caller_file.map_or(false, |fid| {
                self.symbols.get(&h).map_or(false, |s| s.file_id == fid)
            })
        }).or(candidates.first()).copied()
    }

    /// Resolve `tests_symbol` edges for all `Kind::Test` symbols.
    /// For each test symbol that has a `subject_name` in its TestMeta annotation,
    /// attempt to resolve the subject to a concrete symbol hash via deps or name lookup.
    /// Creates Test-typed edges. Returns the number of test→implementation edges resolved.
    pub fn resolve_test_edges(&self) -> usize {
        use crate::symbol::{Annotation, Kind};

        let test_hashes: Vec<u64> = self.symbols.iter()
            .filter(|r| r.value().kind == Kind::Test)
            .map(|r| *r.key())
            .collect();

        let mut resolved = 0;

        for test_hash in test_hashes {
            let (subject_name, dep_targets) = {
                let Some(sym) = self.symbols.get(&test_hash) else { continue };
                if sym.tests_symbol.is_some() {
                    continue;
                }
                let subject = sym.annotations.iter().find_map(|a| {
                    if let Annotation::TestMeta(meta) = a {
                        meta.subject_name.clone()
                    } else {
                        None
                    }
                });
                let targets: Vec<u64> = sym.outgoing.iter()
                    .filter(|e| !e.kind.is_statistical())
                    .map(|e| e.target)
                    .collect();
                (subject, targets)
            };

            let mut target: Option<u64> = None;
            for &dep_hash in &dep_targets {
                if let Some(dep_sym) = self.symbols.get(&dep_hash) {
                    if dep_sym.kind != Kind::Test && dep_sym.kind.is_testable_surface() {
                        target = Some(dep_hash);
                        break;
                    }
                }
            }

            if target.is_none() {
                if let Some(ref name) = subject_name {
                    let caller_file = self.symbols.get(&test_hash).map(|s| s.file_id);
                    let candidates = self.resolve(name, caller_file);
                    for &candidate in &candidates {
                        if let Some(cand_sym) = self.symbols.get(&candidate) {
                            if cand_sym.kind != Kind::Test {
                                target = Some(candidate);
                                break;
                            }
                        }
                    }
                }
            }

            if let Some(target_hash) = target {
                self.add_typed_edge(test_hash, target_hash, EdgeKind::Test, EdgeKind::Test.breaking_weight());
                if let Some(mut sym) = self.symbols.get_mut(&test_hash) {
                    sym.tests_symbol = Some(target_hash);
                    resolved += 1;
                }
            }
        }

        resolved
    }

    /// Evict coldest symbols to bring memory under budget.
    /// Returns the number of evicted symbols for optional warm-tier demotion.
    pub fn evict(&self) -> usize {
        let current = self.used.load(Ordering::Relaxed);
        if current <= self.budget {
            return 0;
        }

        let mut entries: Vec<(u64, i64)> = self.accessed
            .iter()
            .map(|r| (*r.key(), *r.value()))
            .collect();
        entries.sort_by_key(|(_, ts)| *ts);

        let target = self.budget * 9 / 10;
        let mut freed = 0;
        let mut evicted = 0;

        for (hash, _) in entries {
            if current - freed <= target {
                break;
            }
            if let Some((_, sym)) = self.symbols.remove(&hash) {
                freed += sym.footprint();
                self.used.fetch_sub(sym.footprint(), Ordering::Relaxed);
                if let Some(mut names) = self.by_name.get_mut(&sym.name) {
                    names.retain(|h| *h != hash);
                }
                if let Some(mut file_syms) = self.by_file.get_mut(&sym.file_id) {
                    file_syms.retain(|h| *h != hash);
                }
                self.clean_fqn_suffix_index(&sym.fqn, hash);
                self.accessed.remove(&hash);
                evicted += 1;
            }
        }

        evicted
    }

    /// Remove a hash from the FQN suffix index, using the same suffix logic as insert().
    fn clean_fqn_suffix_index(&self, fqn: &str, hash: u64) {
        let mut colons = 0;
        let mut suffix_start = None;
        for (i, _) in fqn.rmatch_indices("::") {
            colons += 1;
            if colons == 1 {
                suffix_start = Some(i + 2);
            }
            if colons == 2 {
                let suffix = &fqn[i + 2..];
                if let Some(mut v) = self.by_fqn_suffix.get_mut(suffix) {
                    v.retain(|h| *h != hash);
                }
                break;
            }
        }
        if let Some(pos) = suffix_start {
            let last_seg = &fqn[pos..];
            if !last_seg.is_empty() && colons >= 1 {
                if let Some(mut v) = self.by_fqn_suffix.get_mut(last_seg) {
                    v.retain(|h| *h != hash);
                }
            }
        }
    }

    /// Check if memory usage is at or above budget.
    pub fn over_budget(&self) -> bool {
        self.used.load(Ordering::Relaxed) >= self.budget
    }

    /// Create a serializable snapshot of the current graph state.
    pub fn to_snapshot(&self) -> GraphSnapshot {
        GraphSnapshot {
            files: self.files.read().clone_inner(),
            symbols: self.symbols.iter().map(|r| r.value().clone()).collect(),
            registry: Some(self.registry.read().clone()),
        }
    }

    /// Populate graph from a deserialized snapshot (used by encrypted IO and load).
    pub fn load_from_snapshot(&self, snapshot: GraphSnapshot) {
        {
            let mut ft = self.files.write();
            *ft = snapshot.files.into();
        }
        if let Some(reg) = snapshot.registry {
            *self.registry.write() = reg;
        }
        for sym in snapshot.symbols {
            self.insert(sym);
        }
    }

    /// Persist graph to disk as compressed JSON snapshot + replay any pending WAL.
    pub fn save(&self, path: &Path) -> Result<()> {
        let snapshot = GraphSnapshot {
            files: self.files.read().clone_inner(),
            symbols: self.symbols.iter().map(|r| r.value().clone()).collect(),
            registry: Some(self.registry.read().clone()),
        };
        let json = serde_json::to_vec(&snapshot)?;
        let mut encoder = ZlibEncoder::new(Vec::new(), Compression::fast());
        encoder.write_all(&json).map_err(|e| Error::Compression(e.to_string()))?;
        let compressed = encoder.finish().map_err(|e| Error::Compression(e.to_string()))?;
        std::fs::write(path, compressed)?;

        // Write pending WAL alongside snapshot
        let wal_path = path.with_extension("wal");
        let wal_ops = self.wal_drain();
        if !wal_ops.is_empty() {
            let wal_json = serde_json::to_vec(&wal_ops)?;
            std::fs::write(&wal_path, wal_json)?;
        } else if wal_path.exists() {
            let _ = std::fs::remove_file(&wal_path);
        }

        Ok(())
    }

    /// Load graph from disk. Replays WAL if present.
    pub fn load(path: &Path, budget_mb: usize) -> Result<Self> {
        let compressed = std::fs::read(path)?;
        let mut decoder = ZlibDecoder::new(&compressed[..]);
        let mut json = Vec::new();
        decoder.read_to_end(&mut json).map_err(|e| Error::Compression(e.to_string()))?;
        let snapshot: GraphSnapshot = serde_json::from_slice(&json)?;

        let graph = Graph::new(budget_mb);
        {
            let mut ft = graph.files.write();
            *ft = snapshot.files.into();
        }
        if let Some(reg) = snapshot.registry {
            *graph.registry.write() = reg;
        }
        for sym in snapshot.symbols {
            graph.insert(sym);
        }

        // Replay WAL if it exists
        let wal_path = path.with_extension("wal");
        if wal_path.exists() {
            if let Ok(wal_bytes) = std::fs::read(&wal_path) {
                if let Ok(ops) = serde_json::from_slice::<Vec<GraphOp>>(&wal_bytes) {
                    graph.replay_wal(&ops);
                }
                let _ = std::fs::remove_file(&wal_path);
            }
        }

        Ok(graph)
    }

    /// Replay a set of WAL operations into the graph.
    pub fn replay_wal(&self, ops: &[GraphOp]) {
        for op in ops {
            match op {
                GraphOp::UpsertSymbol(sym) => {
                    self.insert(sym.clone());
                }
                GraphOp::RemoveSymbol(hash) => {
                    self.remove_symbol(*hash);
                }
                GraphOp::AddEdge { from, to, kind, weight, cross_repo } => {
                    if let Some(mut sym) = self.symbols.get_mut(from) {
                        let edge = Edge { target: *to, kind: *kind, weight: *weight, cross_repo: *cross_repo };
                        if !sym.outgoing.iter().any(|e| e.target == *to && e.kind == *kind) {
                            sym.outgoing.push(edge);
                        }
                    }
                    if let Some(mut sym) = self.symbols.get_mut(to) {
                        let edge = Edge { target: *from, kind: *kind, weight: *weight, cross_repo: *cross_repo };
                        if !sym.incoming.iter().any(|e| e.target == *from && e.kind == *kind) {
                            sym.incoming.push(edge);
                        }
                    }
                }
                GraphOp::RemoveEdge { from, to, kind } => {
                    if let Some(mut sym) = self.symbols.get_mut(from) {
                        sym.outgoing.retain(|e| !(e.target == *to && e.kind == *kind));
                    }
                    if let Some(mut sym) = self.symbols.get_mut(to) {
                        sym.incoming.retain(|e| !(e.target == *from && e.kind == *kind));
                    }
                }
                GraphOp::RegisterRepo { name, origin } => {
                    self.registry.write().register(name.clone(), origin.clone());
                }
            }
        }
    }

    /// C4: Probabilistic LRU — only update access timestamp when it's stale
    /// (>1 second old) or on a hash-sampled ~10% of accesses.
    /// Reduces DashMap write contention by ~10x while barely affecting eviction accuracy.
    fn touch(&self, hash: u64) {
        let now = Self::now();
        if let Some(last) = self.accessed.get(&hash) {
            if now - *last <= 1 {
                // Recently touched: skip write unless hash-sampled
                if (hash ^ now as u64) & 0xF != 0 {
                    return;
                }
            }
        }
        self.accessed.insert(hash, now);
    }

    fn now() -> i64 {
        SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap_or_default()
            .as_secs() as i64
    }
}

#[derive(Serialize, Deserialize)]
pub struct GraphSnapshot {
    pub files: FileTableSnapshot,
    pub symbols: Vec<Symbol>,
    #[serde(default)]
    pub registry: Option<RepoRegistry>,
}

#[derive(Serialize, Deserialize)]
pub struct FileTableSnapshot {
    pub to_id: HashMap<String, u32>,
    pub to_path: HashMap<u32, String>,
    pub next: u32,
}

impl FileTable {
    fn clone_inner(&self) -> FileTableSnapshot {
        FileTableSnapshot {
            to_id: self.to_id.clone(),
            to_path: self.to_path.clone(),
            next: self.next,
        }
    }
}

impl From<FileTableSnapshot> for FileTable {
    fn from(s: FileTableSnapshot) -> Self {
        Self {
            to_id: s.to_id,
            to_path: s.to_path,
            next: s.next,
        }
    }
}

/// D2: Bounded LRU cache for offloaded symbol source code.
/// When the graph is under memory pressure, cold symbols have their source
/// moved here. The cache evicts the least-recently-used entries when full.
struct SourceCache {
    entries: std::collections::HashMap<u64, String>,
    order: std::collections::VecDeque<u64>,
    capacity: usize,
}

impl SourceCache {
    fn new(capacity: usize) -> Self {
        Self {
            entries: std::collections::HashMap::with_capacity(capacity),
            order: std::collections::VecDeque::with_capacity(capacity),
            capacity,
        }
    }

    fn put(&mut self, hash: u64, source: String) {
        if self.entries.contains_key(&hash) {
            return;
        }
        while self.entries.len() >= self.capacity {
            if let Some(old) = self.order.pop_front() {
                self.entries.remove(&old);
            }
        }
        self.entries.insert(hash, source);
        self.order.push_back(hash);
    }

    fn get(&mut self, hash: u64) -> Option<String> {
        if let Some(source) = self.entries.get(&hash) {
            // Move to back (most recently used)
            self.order.retain(|&h| h != hash);
            self.order.push_back(hash);
            Some(source.clone())
        } else {
            None
        }
    }
}

/// Result of diffing two graph states (base vs live).
#[derive(Debug, Clone, Default)]
pub struct GraphDelta {
    /// Symbols whose FQN exists in both but whose content changed.
    pub changed: Vec<ChangedSymbol>,
    /// Symbols in the live graph that don't exist in the base.
    pub added: Vec<u64>,
    /// Symbols in the base graph that don't exist in the live.
    pub removed: Vec<u64>,
    /// Symbols with incoming edges from changed/removed symbols (1-hop dependents).
    pub affected_dependents: Vec<u64>,
}

#[derive(Debug, Clone)]
pub struct ChangedSymbol {
    pub hash: u64,
    pub fqn: String,
    /// True if only the body changed (signature stayed the same).
    pub body_only: bool,
}

impl GraphDelta {
    pub fn is_empty(&self) -> bool {
        self.changed.is_empty() && self.added.is_empty() && self.removed.is_empty()
    }

    /// All symbol hashes that are directly affected (changed + added + removed).
    pub fn all_affected_hashes(&self) -> Vec<u64> {
        let mut out: Vec<u64> = self.changed.iter().map(|c| c.hash).collect();
        out.extend(&self.added);
        out.extend(&self.removed);
        out
    }
}

/// Compute the semantic diff between a base graph (e.g. main branch) and the live graph.
/// Compares symbols by hash (derived from FQN); detects added, removed, and changed.
pub fn graph_diff(base: &Graph, live: &Graph) -> GraphDelta {
    let mut delta = GraphDelta::default();

    // Walk live graph: find changed and added symbols
    for entry in live.symbols.iter() {
        let live_sym = entry.value();
        let hash = live_sym.hash;

        match base.symbols.get(&hash) {
            Some(base_sym) => {
                let sig_changed = live_sym.sig_hash != base_sym.sig_hash;
                let body_changed = live_sym.source_hash() != base_sym.source_hash();
                if sig_changed || body_changed {
                    delta.changed.push(ChangedSymbol {
                        hash,
                        fqn: live_sym.fqn.clone(),
                        body_only: !sig_changed && body_changed,
                    });
                }
            }
            None => {
                delta.added.push(hash);
            }
        }
    }

    // Walk base graph: find removed symbols (hash in base but not in live)
    for entry in base.symbols.iter() {
        let hash = *entry.key();
        if !live.symbols.contains_key(&hash) {
            delta.removed.push(hash);
        }
    }

    // Collect 1-hop dependents of changed/removed symbols from the live graph
    let mut dependent_set: HashSet<u64> = HashSet::new();
    let direct: HashSet<u64> = delta.all_affected_hashes().into_iter().collect();
    for &hash in &direct {
        if let Some(sym) = live.symbols.get(&hash) {
            for edge in &sym.incoming {
                if !edge.kind.is_statistical() && !direct.contains(&edge.target) {
                    dependent_set.insert(edge.target);
                }
            }
        }
    }
    delta.affected_dependents = dependent_set.into_iter().collect();

    delta
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::symbol::Kind;

    fn make_graph() -> Graph {
        let g = Graph::new(64);
        let fid = g.register_file("src/auth.rs");

        let login = Symbol::new("login".into(), "auth::login".into(), Kind::Function, fid, 1, 10);
        let validate = Symbol::new("validate".into(), "auth::validate".into(), Kind::Function, fid, 12, 20);

        let login_hash = login.hash;
        let validate_hash = validate.hash;

        g.insert(login);
        g.insert(validate);
        g.add_typed_edge(login_hash, validate_hash, EdgeKind::Call, 200);
        g
    }

    #[test]
    fn insert_and_get() {
        let g = make_graph();
        let hashes = g.resolve("login", None);
        assert_eq!(hashes.len(), 1);
        let sym = g.get(hashes[0]).unwrap();
        assert_eq!(sym.name, "login");
    }

    #[test]
    fn typed_edge_wiring() {
        let g = make_graph();
        let login_hash = g.resolve("login", None)[0];
        let validate_hash = g.resolve("validate", None)[0];

        let login = g.get(login_hash).unwrap();
        assert_eq!(login.outgoing.len(), 1);
        assert_eq!(login.outgoing[0].kind, EdgeKind::Call);
        assert_eq!(login.outgoing[0].target, validate_hash);

        let validate = g.get(validate_hash).unwrap();
        assert_eq!(validate.incoming.len(), 1);
        assert_eq!(validate.incoming[0].target, login_hash);
    }

    #[test]
    fn neighborhood_traversal() {
        let g = make_graph();
        let login_hash = g.resolve("login", None)[0];
        let neighbors = g.neighborhood(login_hash, 1);
        assert_eq!(neighbors.len(), 2);
    }

    #[test]
    fn filtered_neighborhood() {
        let g = make_graph();
        let login_hash = g.resolve("login", None)[0];
        let validate_hash = g.resolve("validate", None)[0];

        g.add_cochange(login_hash, validate_hash);

        let call_only = g.neighborhood_filtered(login_hash, 1, &[EdgeKind::Call]);
        assert_eq!(call_only.len(), 2);

        let cochange_only = g.neighborhood_filtered(login_hash, 1, &[EdgeKind::Cochange]);
        assert_eq!(cochange_only.len(), 2);
    }

    #[test]
    fn remove_file_cleans_up() {
        let g = make_graph();
        let fid = g.file_id("src/auth.rs").unwrap();
        assert_eq!(g.stats().symbols, 2);
        g.remove_file(fid);
        assert_eq!(g.stats().symbols, 0);
    }

    #[test]
    fn save_load_roundtrip() {
        let g = make_graph();
        let tmp = std::env::temp_dir().join("wrkr_test_graph_v2.bin");
        g.save(&tmp).unwrap();
        let loaded = Graph::load(&tmp, 64).unwrap();
        assert_eq!(loaded.stats().symbols, 2);

        let login_hash = loaded.resolve("login", None)[0];
        let login = loaded.get(login_hash).unwrap();
        assert_eq!(login.outgoing.len(), 1);
        assert_eq!(login.outgoing[0].kind, EdgeKind::Call);

        std::fs::remove_file(&tmp).ok();
        let _ = std::fs::remove_file(tmp.with_extension("wal"));
    }

    #[test]
    fn repo_registry() {
        let g = Graph::new(64);
        let id1 = g.register_repo("user-svc".into(), "github.com/org/user-svc".into());
        let id2 = g.register_repo("order-svc".into(), "github.com/org/order-svc".into());
        assert_ne!(id1, id2);

        let dup = g.register_repo("user-svc".into(), "github.com/org/user-svc".into());
        assert_eq!(id1, dup, "same origin should return same ID");

        assert!(g.repo_info(id1).is_some());
        assert_eq!(g.repo_id_by_name("order-svc"), Some(id2));
    }

    #[test]
    fn cross_repo_edge_detection() {
        let g = Graph::new(64);
        let fid_a = g.register_file("repo-a/src/handler.rs");
        let fid_b = g.register_file("repo-b/src/client.rs");
        let repo_a = g.register_repo("repo-a".into(), "github.com/org/repo-a".into());

        let mut handler = Symbol::new("handle_users".into(), "handler::handle_users".into(), Kind::Function, fid_a, 1, 10);
        handler.repo_id = repo_a;
        let client = Symbol::new("fetch_users".into(), "client::fetch_users".into(), Kind::Function, fid_b, 1, 10);

        let handler_hash = handler.hash;
        let client_hash = client.hash;
        g.insert(handler);
        g.insert(client);

        g.add_typed_edge(client_hash, handler_hash, EdgeKind::ApiCall, 220);

        let client_sym = g.get(client_hash).unwrap();
        assert_eq!(client_sym.outgoing.len(), 1);
        assert_eq!(client_sym.outgoing[0].kind, EdgeKind::ApiCall);
        assert_eq!(client_sym.outgoing[0].cross_repo, Some(repo_a));
    }

    #[test]
    fn wal_replay() {
        let g = Graph::new(64);
        let fid = g.register_file("src/main.rs");
        let sym = Symbol::new("main".into(), "crate::main".into(), Kind::Function, fid, 1, 5);
        let h = sym.hash;
        g.insert(sym);

        let ops = vec![
            GraphOp::AddEdge { from: h, to: 999, kind: EdgeKind::Import, weight: 180, cross_repo: None },
        ];
        g.replay_wal(&ops);

        let s = g.get(h).unwrap();
        assert_eq!(s.outgoing.len(), 1);
        assert_eq!(s.outgoing[0].kind, EdgeKind::Import);
    }

    #[test]
    fn backward_compat_deps() {
        let g = make_graph();
        let login_hash = g.resolve("login", None)[0];
        let login = g.get(login_hash).unwrap();
        assert_eq!(login.deps().len(), 1, "backward-compat deps() should work");
    }

    #[test]
    fn cross_language_edge_linking() {
        // Simulates a real org: Python API → TypeScript frontend → Go microservice
        // with a Java shared type and a Rust CLI calling the Go service.
        // All connected through name-based resolution across 5 languages.
        let g = Graph::new(256);

        // 5 repos, 5 languages
        let repo_py = g.register_repo("user-api".into(), "github.com/org/user-api".into());
        let repo_ts = g.register_repo("web-app".into(), "github.com/org/web-app".into());
        let repo_go = g.register_repo("order-svc".into(), "github.com/org/order-svc".into());
        let repo_java = g.register_repo("shared-models".into(), "github.com/org/shared-models".into());
        let repo_rs = g.register_repo("wrkr-cli".into(), "github.com/org/wrkr-cli".into());

        let f_py = g.register_file("user-api/src/routes.py");
        let f_ts = g.register_file("web-app/src/api.ts");
        let f_go = g.register_file("order-svc/internal/handler.go");
        let f_java = g.register_file("shared-models/src/User.java");
        let f_rs = g.register_file("wrkr-cli/src/client.rs");

        // Python: get_user handler
        let mut py_fn = Symbol::new(
            "get_user".into(), "user_api::routes::get_user".into(),
            Kind::Function, f_py, 1, 20,
        );
        py_fn.repo_id = repo_py;
        py_fn.set_source("def get_user(user_id): return UserRepo.find(user_id)");
        let h_py = py_fn.hash;

        // TypeScript: fetchUser calls Python API
        let mut ts_fn = Symbol::new(
            "fetchUser".into(), "web_app::api::fetchUser".into(),
            Kind::Function, f_ts, 1, 15,
        );
        ts_fn.repo_id = repo_ts;
        ts_fn.set_source("async function fetchUser(id: string): Promise<User> { return fetch('/api/users/' + id); }");
        let h_ts = ts_fn.hash;

        // Go: ProcessOrder calls get_user via gRPC
        let mut go_fn = Symbol::new(
            "ProcessOrder".into(), "order_svc::handler::ProcessOrder".into(),
            Kind::Function, f_go, 1, 30,
        );
        go_fn.repo_id = repo_go;
        go_fn.set_source("func ProcessOrder(ctx context.Context, order Order) error { user := userClient.GetUser(order.UserID); return nil }");
        let h_go = go_fn.hash;

        // Java: User shared type used by Python and Go
        let mut java_type = Symbol::new(
            "User".into(), "shared_models::User".into(),
            Kind::Struct, f_java, 1, 25,
        );
        java_type.repo_id = repo_java;
        let h_java = java_type.hash;

        // Rust: CLI function that calls ProcessOrder
        let mut rs_fn = Symbol::new(
            "submit_order".into(), "wrkr_cli::client::submit_order".into(),
            Kind::Function, f_rs, 1, 10,
        );
        rs_fn.repo_id = repo_rs;
        rs_fn.set_source("fn submit_order(order: &Order) -> Result<()> { client.process_order(order)?; Ok(()) }");
        let h_rs = rs_fn.hash;

        g.insert(py_fn);
        g.insert(ts_fn);
        g.insert(go_fn);
        g.insert(java_type);
        g.insert(rs_fn);

        // Wire edges across languages:
        // TS → Python (ApiCall: frontend calls backend)
        g.add_typed_edge(h_ts, h_py, EdgeKind::ApiCall, 220);
        // Go → Python (ApiCall: microservice calls user API)
        g.add_typed_edge(h_go, h_py, EdgeKind::ApiCall, 200);
        // Rust → Go (Call: CLI calls order service)
        g.add_typed_edge(h_rs, h_go, EdgeKind::Call, 200);
        // Python → Java (TypeRef: Python handler returns User type)
        g.add_typed_edge(h_py, h_java, EdgeKind::TypeRef, 180);
        // TS → Java (TypeRef: TS fetchUser returns User)
        g.add_typed_edge(h_ts, h_java, EdgeKind::TypeRef, 180);
        // Go → Java (SharedType: Go uses User from shared models)
        g.add_typed_edge(h_go, h_java, EdgeKind::SharedType, 190);

        // ─── Verify edges exist across all language boundaries ───

        let ts_sym = g.get(h_ts).unwrap();
        assert_eq!(ts_sym.outgoing.len(), 2, "TS should have 2 outgoing: ApiCall→Py, TypeRef→Java");
        assert!(ts_sym.outgoing.iter().any(|e| e.target == h_py && e.kind == EdgeKind::ApiCall));
        assert!(ts_sym.outgoing.iter().any(|e| e.target == h_java && e.kind == EdgeKind::TypeRef));

        let py_sym = g.get(h_py).unwrap();
        assert_eq!(py_sym.incoming.len(), 2, "Python should have 2 incoming: from TS and Go");
        assert!(py_sym.incoming.iter().any(|e| e.target == h_ts && e.kind == EdgeKind::ApiCall));
        assert!(py_sym.incoming.iter().any(|e| e.target == h_go && e.kind == EdgeKind::ApiCall));

        let go_sym = g.get(h_go).unwrap();
        assert_eq!(go_sym.outgoing.len(), 2, "Go should have 2 outgoing: ApiCall→Py, SharedType→Java");
        assert!(go_sym.incoming.iter().any(|e| e.target == h_rs), "Go should have incoming from Rust");

        let java_sym = g.get(h_java).unwrap();
        assert_eq!(java_sym.incoming.len(), 3, "Java User should be referenced by Py, TS, Go");

        // ─── Multi-hop traversal: Rust→Go→Python→Java in 3 hops ───

        let reachable = g.neighborhood(h_rs, 4);
        assert!(reachable.contains(&h_go), "Rust should reach Go at 1 hop");
        assert!(reachable.contains(&h_py), "Rust should reach Python at 2 hops via Go→Py");
        assert!(reachable.contains(&h_java), "Rust should reach Java at 3 hops via Go→Py→Java");
        assert!(reachable.contains(&h_ts), "Rust should reach TS at 3 hops via Go→Py←TS (incoming)");

        // ─── Filtered traversal: only structural edges ───

        let structural = g.neighborhood_filtered(h_rs, 4, &[
            EdgeKind::Call, EdgeKind::ApiCall, EdgeKind::TypeRef, EdgeKind::SharedType,
        ]);
        assert!(structural.len() >= 4, "filtered traversal should still reach 4+ symbols");

        // ─── Cross-repo edges are properly flagged ───

        let ts_to_py = ts_sym.outgoing.iter().find(|e| e.target == h_py).unwrap();
        assert!(ts_to_py.cross_repo.is_some(), "TS→Py should be flagged as cross-repo");
    }
}

/// Match an HTTP client path against a route definition path.
/// Handles parameterized segments: `:id`, `{id}`, `<id>`, `[id]`.
fn paths_match(client_path: &str, route_path: &str) -> bool {
    let client_parts: Vec<&str> = client_path.trim_matches('/').split('/').collect();
    let route_parts: Vec<&str> = route_path.trim_matches('/').split('/').collect();

    if client_parts.len() != route_parts.len() {
        return false;
    }

    client_parts.iter().zip(route_parts.iter()).all(|(c, r)| {
        c == r
            || r.starts_with(':')
            || (r.starts_with('{') && r.ends_with('}'))
            || (r.starts_with('<') && r.ends_with('>'))
            || (r.starts_with('[') && r.ends_with(']'))
    })
}
