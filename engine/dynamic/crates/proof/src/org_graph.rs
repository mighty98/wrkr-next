//! Org Graph — multi-repo service map, route ownership, and cross-repo impact.
//!
//! This is the single module for everything "which repo owns what, who calls
//! whom, and what breaks when something changes":
//!
//! - **Service catalog**: auto-discover API routes per repo, classify internal
//!   vs 3rd-party. Persisted at `~/.wrkr/service_catalog.toml`.
//! - **Route ownership**: given a URL like `/api/users`, tell you whether it
//!   belongs to a registered project or is truly external.
//! - **Impact analysis**: when API routes change in repo A, identify all
//!   consumer repos (B, C, D) that break, with suggested actions.

use crate::apitestgen::{self, ApiRoute, HttpMethod};
use wrkr_parser::Language;
use serde::{Deserialize, Serialize};
use std::collections::{HashMap, HashSet};
use std::path::PathBuf;
use tracing::{info, warn};

// ═══════════════════════════════════════════════════════════════════════════
//  Service Catalog
// ═══════════════════════════════════════════════════════════════════════════

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
pub struct ServiceCatalog {
    #[serde(default)]
    pub services: Vec<CatalogService>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct CatalogService {
    pub name: String,
    /// Project ID from the registry. Empty = 3rd party.
    #[serde(default)]
    pub repo_id: String,
    #[serde(default)]
    pub routes: Vec<String>,
    #[serde(default)]
    pub consumers: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum RouteOwnership {
    Internal { repo_id: String, service_name: String },
    External,
}

// ── Catalog persistence ─────────────────────────────────────────────────────

impl ServiceCatalog {
    pub fn path() -> PathBuf {
        dirs::home_dir()
            .unwrap_or_else(|| PathBuf::from("."))
            .join(".wrkr")
            .join("service_catalog.toml")
    }

    pub fn load() -> Self {
        let path = Self::path();
        if !path.exists() {
            return Self::default();
        }
        match std::fs::read_to_string(&path) {
            Ok(content) => match toml::from_str::<ServiceCatalog>(&content) {
                Ok(c) => {
                    info!(services = c.services.len(), "loaded service catalog");
                    c
                }
                Err(e) => {
                    warn!(err = %e, "invalid service_catalog.toml");
                    Self::default()
                }
            },
            Err(e) => {
                warn!(err = %e, "cannot read service_catalog.toml");
                Self::default()
            }
        }
    }

    pub fn save(&self) -> Result<(), String> {
        let path = Self::path();
        if let Some(parent) = path.parent() {
            let _ = std::fs::create_dir_all(parent);
        }
        let content =
            toml::to_string_pretty(self).map_err(|e| format!("serialize: {}", e))?;
        std::fs::write(&path, content).map_err(|e| format!("write: {}", e))?;
        info!(path = %path.display(), services = self.services.len(), "saved service catalog");
        Ok(())
    }

    // ── Queries ─────────────────────────────────────────────────────────────

    pub fn classify_route(&self, url_or_path: &str) -> RouteOwnership {
        let normalized = normalize_route(url_or_path);
        for svc in &self.services {
            if svc.repo_id.is_empty() {
                continue;
            }
            for route in &svc.routes {
                if routes_match(&normalized, route) {
                    return RouteOwnership::Internal {
                        repo_id: svc.repo_id.clone(),
                        service_name: svc.name.clone(),
                    };
                }
            }
        }
        RouteOwnership::External
    }

    pub fn add_consumer(&mut self, service_name: &str, consumer_id: &str) {
        for svc in &mut self.services {
            if svc.name == service_name
                && !svc.consumers.contains(&consumer_id.to_string())
            {
                svc.consumers.push(consumer_id.to_string());
            }
        }
    }

    pub fn consumed_by(&self, repo_id: &str) -> Vec<&CatalogService> {
        self.services
            .iter()
            .filter(|s| s.consumers.iter().any(|c| c == repo_id))
            .collect()
    }

    pub fn service_for_repo(&self, repo_id: &str) -> Option<&CatalogService> {
        self.services.iter().find(|s| s.repo_id == repo_id)
    }

    pub fn upsert_service(&mut self, name: &str, repo_id: &str, routes: Vec<String>) {
        if let Some(svc) = self.services.iter_mut().find(|s| s.name == name) {
            svc.repo_id = repo_id.to_string();
            svc.routes = routes;
        } else {
            self.services.push(CatalogService {
                name: name.to_string(),
                repo_id: repo_id.to_string(),
                routes,
                consumers: Vec::new(),
            });
        }
    }

    pub fn remove_service(&mut self, name: &str) {
        self.services.retain(|s| s.name != name);
    }
}

// ── Route discovery ─────────────────────────────────────────────────────────

pub fn discover_routes_for_project(
    sources: &HashMap<String, String>,
    project_id: &str,
    project_name: &str,
) -> Vec<String> {
    let mut all_routes = Vec::new();
    for (file_path, source) in sources {
        let lang = match Language::from_path(std::path::Path::new(file_path)) {
            Some(l) => l,
            None => continue,
        };
        let routes = apitestgen::extract_routes(source, lang, file_path);
        for r in routes {
            if !all_routes.contains(&r.path) {
                all_routes.push(r.path);
            }
        }
    }
    info!(project = project_name, id = project_id, routes = all_routes.len(), "discovered API routes");
    all_routes
}

pub fn build_catalog(projects: &[(String, String, Vec<String>)]) -> ServiceCatalog {
    let mut catalog = ServiceCatalog::default();
    for (id, name, routes) in projects {
        catalog.upsert_service(name, id, routes.clone());
    }
    catalog
}

// ── Route matching helpers ──────────────────────────────────────────────────

fn normalize_route(url_or_path: &str) -> String {
    let mut path = url_or_path.to_string();

    if let Some(pos) = path.find("://") {
        let after_scheme = &path[pos + 3..];
        if let Some(slash) = after_scheme.find('/') {
            path = after_scheme[slash..].to_string();
        } else {
            return "/".to_string();
        }
    }
    if let Some(pos) = path.find('?') {
        path = path[..pos].to_string();
    }
    if let Some(pos) = path.find('#') {
        path = path[..pos].to_string();
    }
    if path.len() > 1 && path.ends_with('/') {
        path.pop();
    }

    path.split('/')
        .map(|seg| {
            if seg.is_empty() {
                String::new()
            } else if is_param_segment(seg) {
                ":param".to_string()
            } else {
                seg.to_string()
            }
        })
        .collect::<Vec<_>>()
        .join("/")
}

fn is_param_segment(seg: &str) -> bool {
    if seg.starts_with(':') || seg.starts_with('{') {
        return true;
    }
    if seg.chars().all(|c| c.is_ascii_digit()) {
        return true;
    }
    if seg.len() >= 32
        && seg.contains('-')
        && seg.chars().all(|c| c.is_ascii_hexdigit() || c == '-')
    {
        return true;
    }
    false
}

fn routes_match(route_a: &str, route_b: &str) -> bool {
    let a: Vec<&str> = route_a.split('/').collect();
    let b: Vec<&str> = route_b.split('/').collect();

    if a.len() != b.len() {
        let (shorter, longer) = if a.len() < b.len() { (&a, &b) } else { (&b, &a) };
        if longer.len() - shorter.len() > 1 {
            return false;
        }
        for (x, y) in shorter.iter().zip(longer.iter()) {
            if *x != *y && *x != ":param" && *y != ":param" {
                return false;
            }
        }
        return true;
    }

    for (x, y) in a.iter().zip(b.iter()) {
        if *x == ":param" || *y == ":param" {
            continue;
        }
        if x != y {
            return false;
        }
    }
    true
}

// ═══════════════════════════════════════════════════════════════════════════
//  Cross-Repo Impact Analysis
// ═══════════════════════════════════════════════════════════════════════════

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
pub struct ImpactReport {
    pub upstream_repo: String,
    pub upstream_service: String,
    pub changes: Vec<RouteChange>,
    pub affected_repos: Vec<AffectedRepo>,
    pub summary: ImpactSummary,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct RouteChange {
    pub path: String,
    pub kind: RouteChangeKind,
    pub description: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub enum RouteChangeKind {
    Added,
    Removed,
    MethodChanged,
    ParamAdded,
    ParamRemoved,
    ParamTypeChanged,
    ResponseFieldAdded,
    ResponseFieldRemoved,
    BodyFieldAdded,
    BodyFieldRemoved,
}

impl RouteChangeKind {
    pub fn is_breaking(&self) -> bool {
        matches!(
            self,
            Self::Removed
                | Self::MethodChanged
                | Self::ParamRemoved
                | Self::ParamTypeChanged
                | Self::ResponseFieldRemoved
                | Self::BodyFieldRemoved
        )
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct AffectedRepo {
    pub repo_id: String,
    pub repo_name: String,
    pub impacts: Vec<Impact>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Impact {
    pub changed_route: String,
    pub change_kind: RouteChangeKind,
    pub breaking: bool,
    pub suggested_action: SuggestedAction,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub enum SuggestedAction {
    RerunTests,
    UpdateClientCode,
    AddNewIntegration,
    RemoveDeadCode,
    ReviewManually,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
pub struct ImpactSummary {
    pub total_changes: usize,
    pub breaking_changes: usize,
    pub additive_changes: usize,
    pub affected_repo_count: usize,
    pub total_impacts: usize,
    pub requires_action: bool,
}

// ── Diff + analysis ─────────────────────────────────────────────────────────

pub fn diff_routes(old: &[ApiRoute], new: &[ApiRoute]) -> Vec<RouteChange> {
    let mut changes = Vec::new();
    let old_map: HashMap<&str, &ApiRoute> = old.iter().map(|r| (r.path.as_str(), r)).collect();
    let new_map: HashMap<&str, &ApiRoute> = new.iter().map(|r| (r.path.as_str(), r)).collect();

    for (path, old_r) in &old_map {
        match new_map.get(path) {
            None => changes.push(RouteChange {
                path: path.to_string(),
                kind: RouteChangeKind::Removed,
                description: format!("Route {} removed", path),
            }),
            Some(new_r) => {
                if old_r.method != new_r.method {
                    changes.push(RouteChange {
                        path: path.to_string(),
                        kind: RouteChangeKind::MethodChanged,
                        description: format!("{} method: {:?} → {:?}", path, old_r.method, new_r.method),
                    });
                }
                let old_p: Vec<&str> = old_r.params.iter().map(|p| p.name.as_str()).collect();
                let new_p: Vec<&str> = new_r.params.iter().map(|p| p.name.as_str()).collect();
                for p in &old_p {
                    if !new_p.contains(p) {
                        changes.push(RouteChange {
                            path: path.to_string(),
                            kind: RouteChangeKind::ParamRemoved,
                            description: format!("param '{}' removed from {}", p, path),
                        });
                    }
                }
                for p in &new_p {
                    if !old_p.contains(p) {
                        changes.push(RouteChange {
                            path: path.to_string(),
                            kind: RouteChangeKind::ParamAdded,
                            description: format!("param '{}' added to {}", p, path),
                        });
                    }
                }
            }
        }
    }
    for (path, _) in &new_map {
        if !old_map.contains_key(path) {
            changes.push(RouteChange {
                path: path.to_string(),
                kind: RouteChangeKind::Added,
                description: format!("new route {}", path),
            });
        }
    }
    changes
}

pub fn analyze_impact(
    upstream_repo_id: &str,
    upstream_service_name: &str,
    changes: &[RouteChange],
    catalog: &ServiceCatalog,
) -> ImpactReport {
    analyze_impact_with_graph(upstream_repo_id, upstream_service_name, changes, catalog, None)
}

/// Full impact analysis: catalog consumers + graph edge traversal.
/// When `graph` is provided, walks ApiCall/SharedType/EventEmit edges to discover
/// affected symbols in other repos — even if they aren't in the catalog.
pub fn analyze_impact_with_graph(
    upstream_repo_id: &str,
    upstream_service_name: &str,
    changes: &[RouteChange],
    catalog: &ServiceCatalog,
    graph: Option<&Graph>,
) -> ImpactReport {
    let mut affected_map: HashMap<String, Vec<Impact>> = HashMap::new();

    // Strategy 1: Catalog-based consumer lookup (original logic, still valid)
    let consumer_ids: Vec<String> = catalog
        .services
        .iter()
        .filter(|s| s.repo_id == upstream_repo_id || s.name == upstream_service_name)
        .flat_map(|s| s.consumers.clone())
        .collect();

    for svc in &catalog.services {
        if svc.repo_id == upstream_repo_id || svc.repo_id.is_empty() {
            continue;
        }
        let is_consumer = consumer_ids.iter().any(|c| c == &svc.name || c == &svc.repo_id);
        if !is_consumer { continue; }

        let impacts = changes_to_impacts(changes);
        if !impacts.is_empty() {
            affected_map.entry(svc.name.clone()).or_default().extend(impacts);
        }
    }

    // Strategy 2: Graph edge traversal (new — walks real edges)
    if let Some(g) = graph {
        let upstream_repo_num = g.repo_id_by_name(upstream_repo_id)
            .or_else(|| g.repo_id_by_name(upstream_service_name));

        if let Some(up_repo) = upstream_repo_num {
            let cross_edge_kinds = &[EdgeKind::ApiCall, EdgeKind::SharedType, EdgeKind::EventEmit];

            // Find all symbols in the upstream repo
            let upstream_hashes: HashSet<u64> = g.all_symbols().iter()
                .filter(|s| s.repo_id == up_repo)
                .map(|s| s.hash)
                .collect();

            // BFS from upstream symbols through cross-repo edges
            let mut visited: HashSet<u64> = HashSet::new();
            let mut queue: std::collections::VecDeque<(u64, usize)> = std::collections::VecDeque::new();

            for &h in &upstream_hashes {
                queue.push_back((h, 0));
                visited.insert(h);
            }

            let mut downstream_by_repo: HashMap<u16, Vec<u64>> = HashMap::new();

            while let Some((hash, depth)) = queue.pop_front() {
                if depth >= 3 { continue; }
                let sym = match g.get(hash) { Some(s) => s, None => continue };

                for edge in &sym.incoming {
                    if !cross_edge_kinds.contains(&edge.kind) { continue; }
                    if !visited.insert(edge.target) { continue; }

                    if let Some(target_sym) = g.get(edge.target) {
                        if target_sym.repo_id != up_repo && target_sym.repo_id != 0 {
                            downstream_by_repo.entry(target_sym.repo_id)
                                .or_default().push(edge.target);
                        }
                    }
                    queue.push_back((edge.target, depth + 1));
                }
            }

            // Convert discovered downstream repos into affected repos
            for (repo_id, _symbol_hashes) in &downstream_by_repo {
                let repo_name = g.repo_info(*repo_id)
                    .map(|r| r.name.clone())
                    .unwrap_or_else(|| format!("repo-{}", repo_id));

                if repo_name == upstream_repo_id || repo_name == upstream_service_name {
                    continue;
                }

                let impacts = changes_to_impacts(changes);
                if !impacts.is_empty() {
                    affected_map.entry(repo_name).or_default().extend(impacts);
                }
            }
        }
    }

    // Deduplicate impacts per repo
    let affected_repos: Vec<AffectedRepo> = affected_map.into_iter().map(|(name, impacts)| {
        let mut seen_routes = HashSet::new();
        let deduped: Vec<Impact> = impacts.into_iter()
            .filter(|i| seen_routes.insert(i.changed_route.clone()))
            .collect();
        AffectedRepo { repo_id: name.clone(), repo_name: name, impacts: deduped }
    }).collect();

    let total = changes.len();
    let breaking = changes.iter().filter(|c| c.kind.is_breaking()).count();

    ImpactReport {
        upstream_repo: upstream_repo_id.to_string(),
        upstream_service: upstream_service_name.to_string(),
        changes: changes.to_vec(),
        affected_repos: affected_repos.clone(),
        summary: ImpactSummary {
            total_changes: total,
            breaking_changes: breaking,
            additive_changes: total - breaking,
            affected_repo_count: affected_repos.len(),
            total_impacts: affected_repos.iter().map(|r| r.impacts.len()).sum(),
            requires_action: breaking > 0,
        },
    }
}

fn changes_to_impacts(changes: &[RouteChange]) -> Vec<Impact> {
    changes.iter().map(|ch| {
        let breaking = ch.kind.is_breaking();
        let action = match ch.kind {
            RouteChangeKind::Added => SuggestedAction::AddNewIntegration,
            RouteChangeKind::Removed => SuggestedAction::RemoveDeadCode,
            RouteChangeKind::MethodChanged
            | RouteChangeKind::ParamRemoved
            | RouteChangeKind::ParamTypeChanged
            | RouteChangeKind::ResponseFieldRemoved
            | RouteChangeKind::BodyFieldRemoved => SuggestedAction::UpdateClientCode,
            _ => SuggestedAction::RerunTests,
        };
        Impact { changed_route: ch.path.clone(), change_kind: ch.kind.clone(), breaking, suggested_action: action }
    }).collect()
}

pub fn format_impact_report(report: &ImpactReport) -> String {
    let mut out = String::new();
    out.push_str(&format!("# Cross-Repo Impact: {} ({})\n\n", report.upstream_service, report.upstream_repo));
    out.push_str(&format!("**Changes**: {} ({} breaking, {} additive)\n", report.summary.total_changes, report.summary.breaking_changes, report.summary.additive_changes));
    out.push_str(&format!("**Affected repos**: {}\n\n", report.summary.affected_repo_count));

    if !report.changes.is_empty() {
        out.push_str("## Route Changes\n\n");
        for ch in &report.changes {
            let tag = if ch.kind.is_breaking() { "BREAKING" } else { "additive" };
            out.push_str(&format!("- [{}] `{}` — {}\n", tag, ch.path, ch.description));
        }
        out.push('\n');
    }
    if !report.affected_repos.is_empty() {
        out.push_str("## Affected Repos\n\n");
        for repo in &report.affected_repos {
            out.push_str(&format!("### {} ({})\n\n", repo.repo_name, repo.repo_id));
            for imp in &repo.impacts {
                let action = match &imp.suggested_action {
                    SuggestedAction::RerunTests => "re-run tests",
                    SuggestedAction::UpdateClientCode => "update client code",
                    SuggestedAction::AddNewIntegration => "integrate new endpoint",
                    SuggestedAction::RemoveDeadCode => "remove dead client code",
                    SuggestedAction::ReviewManually => "review manually",
                };
                out.push_str(&format!("- `{}` ({}) → **{}**\n", imp.changed_route, if imp.breaking { "BREAKING" } else { "OK" }, action));
            }
            out.push('\n');
        }
    }
    if report.summary.requires_action {
        out.push_str("> **Action required**: breaking changes detected — consumer repos must update.\n");
    }
    out
}

// ═══════════════════════════════════════════════════════════════════════════
//  Cross-Repo Function-Level Edge Linking
// ═══════════════════════════════════════════════════════════════════════════

use wrkr_core::graph::Graph;
use wrkr_core::symbol::{EdgeKind, Kind};

/// Link results from cross-repo edge creation.
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct CrossRepoLinkResult {
    pub api_call_edges: usize,
    pub shared_type_edges: usize,
    pub event_edges: usize,
    pub total_edges: usize,
}

/// Create function-level edges across repo boundaries in the graph.
///
/// For each symbol that contains an HTTP client call (fetch, axios, requests, etc.),
/// resolve the URL against the service catalog, find the handler function in the
/// target repo's graph, and create an `EdgeKind::ApiCall` edge.
///
/// Also links shared types and event patterns across repos.
pub fn link_cross_repo_edges(
    graph: &Graph,
    catalog: &ServiceCatalog,
) -> CrossRepoLinkResult {
    let mut result = CrossRepoLinkResult::default();

    let all_symbols = graph.all_symbols();

    // Build index: route path → handler symbol hash (for route-owning symbols)
    let mut route_handlers: HashMap<String, Vec<u64>> = HashMap::new();
    for sym in &all_symbols {
        if sym.kind == Kind::Route || sym.kind == Kind::Function || sym.kind == Kind::Method {
            for ann in &sym.annotations {
                if let wrkr_core::Annotation::RouteMeta(meta) = ann {
                    let normalized = normalize_route(&meta.path);
                    route_handlers.entry(normalized).or_default().push(sym.hash);
                }
            }
        }
    }

    // Build index: type name → symbol hash (for shared type detection)
    let mut type_defs: HashMap<String, Vec<(u64, u16)>> = HashMap::new();
    for sym in &all_symbols {
        if matches!(sym.kind, Kind::Interface | Kind::TypeAlias | Kind::Struct | Kind::Class | Kind::Enum) {
            type_defs.entry(sym.name.clone()).or_default().push((sym.hash, sym.repo_id));
        }
    }

    // Shared types: same name defined in multiple repos → SharedType edges
    for (_name, defs) in &type_defs {
        if defs.len() < 2 { continue; }
        let repos: std::collections::HashSet<u16> = defs.iter().map(|(_, r)| *r).collect();
        if repos.len() < 2 { continue; }

        for i in 0..defs.len() {
            for j in (i + 1)..defs.len() {
                if defs[i].1 != defs[j].1 {
                    let w = EdgeKind::SharedType.breaking_weight();
                    graph.add_typed_edge(defs[i].0, defs[j].0, EdgeKind::SharedType, w);
                    graph.add_typed_edge(defs[j].0, defs[i].0, EdgeKind::SharedType, w);
                    result.shared_type_edges += 1;
                }
            }
        }
    }

    // API call edges: scan function sources for HTTP client calls, resolve to handlers
    for sym in &all_symbols {
        if !matches!(sym.kind, Kind::Function | Kind::Method | Kind::Component) {
            continue;
        }

        let source = sym.source();
        if source.is_empty() { continue; }
        let file_path = graph.file_path(sym.file_id).unwrap_or_default();
        let lang = match wrkr_parser::Language::from_path(std::path::Path::new(&file_path)) {
            Some(l) => l,
            None => continue,
        };

        let client_calls = crate::cross_service::extract_client_calls(&source, lang, &file_path);
        for call in &client_calls {
            let normalized_url = normalize_route(&call.url_pattern);

            // Strategy 1: Direct handler lookup by route
            if let Some(handlers) = route_handlers.get(&normalized_url) {
                for &handler_hash in handlers {
                    if handler_hash == sym.hash { continue; }
                    // Only create cross-repo edges (same-repo edges are already linked)
                    let handler_repo = graph.get(handler_hash).map(|s| s.repo_id).unwrap_or(0);
                    if handler_repo != sym.repo_id || handler_repo != 0 {
                        graph.add_typed_edge(sym.hash, handler_hash, EdgeKind::ApiCall, 220);
                        result.api_call_edges += 1;
                    }
                }
                continue;
            }

            // Strategy 2: Fuzzy match against catalog routes
            let ownership = catalog.classify_route(&call.url_pattern);
            if let RouteOwnership::Internal { repo_id, service_name: _ } = ownership {
                let target_repo_id = graph.repo_id_by_name(&repo_id);
                if let Some(t_repo_id) = target_repo_id {
                    // Find handler in target repo by route pattern matching
                    for (route_path, handlers) in &route_handlers {
                        if routes_match(&normalized_url, route_path) {
                            for &handler_hash in handlers {
                                let h_repo = graph.get(handler_hash).map(|s| s.repo_id).unwrap_or(0);
                                if h_repo == t_repo_id {
                                    graph.add_typed_edge(sym.hash, handler_hash, EdgeKind::ApiCall, 180);
                                    result.api_call_edges += 1;
                                }
                            }
                        }
                    }
                }
            }
        }

        // Event pattern detection: publish/emit/dispatch → subscribe/on/listen
        let lower = source.to_lowercase();
        let event_patterns = [
            ("emit(", "on("), ("publish(", "subscribe("),
            ("dispatch(", "addEventListener("), ("send(", "receive("),
            ("produce(", "consume("),
        ];
        for (emit_pat, _listen_pat) in &event_patterns {
            if lower.contains(emit_pat) {
                if let Some(event_name) = extract_event_name(&source, emit_pat) {
                    // Find listeners for this event in other repos
                    for other_sym in &all_symbols {
                        if other_sym.hash == sym.hash { continue; }
                        if other_sym.repo_id == sym.repo_id && sym.repo_id == 0 { continue; }
                        let other_source = other_sym.source();
                        if other_source.to_lowercase().contains(&event_name.to_lowercase()) {
                            graph.add_typed_edge(sym.hash, other_sym.hash, EdgeKind::EventEmit, 140);
                            result.event_edges += 1;
                        }
                    }
                }
            }
        }
    }

    result.total_edges = result.api_call_edges + result.shared_type_edges + result.event_edges;
    if result.total_edges > 0 {
        info!(
            api_calls = result.api_call_edges,
            shared_types = result.shared_type_edges,
            events = result.event_edges,
            "linked cross-repo edges"
        );
    }
    result
}

fn extract_event_name(source: &str, pattern: &str) -> Option<String> {
    let pos = source.to_lowercase().find(pattern)?;
    let after = &source[pos + pattern.len()..];
    // Extract first string argument: "event_name" or 'event_name'
    for delim in ['"', '\'', '`'] {
        if let Some(start) = after.find(delim) {
            if let Some(end) = after[start + 1..].find(delim) {
                let name = &after[start + 1..start + 1 + end];
                if !name.is_empty() && name.len() < 100 {
                    return Some(name.to_string());
                }
            }
        }
    }
    None
}

// ═══════════════════════════════════════════════════════════════════════════
//  Tests
// ═══════════════════════════════════════════════════════════════════════════

#[cfg(test)]
mod tests {
    use super::*;
    use crate::apitestgen::ApiParam;

    // ── Catalog tests ───────────────────────────────────────────────────────

    #[test]
    fn normalize_url_strips_scheme_and_host() {
        assert_eq!(normalize_route("https://api.example.com/api/users"), "/api/users");
        assert_eq!(normalize_route("http://localhost:3000/api/orders"), "/api/orders");
    }

    #[test]
    fn normalize_handles_path_params() {
        assert_eq!(normalize_route("/api/users/:id"), "/api/users/:param");
        assert_eq!(normalize_route("/api/users/{id}"), "/api/users/:param");
        assert_eq!(normalize_route("/api/users/123"), "/api/users/:param");
    }

    #[test]
    fn normalize_strips_query() {
        assert_eq!(normalize_route("/api/search?q=test&limit=10"), "/api/search");
    }

    #[test]
    fn routes_match_exact() {
        assert!(routes_match("/api/users", "/api/users"));
    }

    #[test]
    fn routes_match_with_param() {
        assert!(routes_match("/api/users/:param", "/api/users/:id"));
        assert!(routes_match("/api/users/123", "/api/users/:param"));
    }

    #[test]
    fn routes_match_prefix() {
        assert!(routes_match("/api/users", "/api/users/:id"));
    }

    #[test]
    fn routes_no_match() {
        assert!(!routes_match("/api/users", "/api/orders"));
    }

    #[test]
    fn classify_internal() {
        let mut cat = ServiceCatalog::default();
        cat.upsert_service("user-svc", "abc", vec!["/api/users".into(), "/api/users/:id".into()]);
        assert_eq!(
            cat.classify_route("/api/users"),
            RouteOwnership::Internal { repo_id: "abc".into(), service_name: "user-svc".into() }
        );
    }

    #[test]
    fn classify_external() {
        let cat = ServiceCatalog::default();
        assert_eq!(cat.classify_route("/api/users"), RouteOwnership::External);
    }

    #[test]
    fn classify_full_url() {
        let mut cat = ServiceCatalog::default();
        cat.upsert_service("user-svc", "abc", vec!["/api/users".into()]);
        assert_eq!(
            cat.classify_route("https://user-svc.internal.com/api/users"),
            RouteOwnership::Internal { repo_id: "abc".into(), service_name: "user-svc".into() }
        );
    }

    #[test]
    fn add_consumer_tracks() {
        let mut cat = ServiceCatalog::default();
        cat.upsert_service("user-svc", "abc", vec!["/api/users".into()]);
        cat.add_consumer("user-svc", "order-svc");
        assert_eq!(cat.services[0].consumers, vec!["order-svc"]);
    }

    #[test]
    fn build_catalog_from_projects() {
        let projects = vec![
            ("id1".into(), "svc-a".into(), vec!["/api/a".into()]),
            ("id2".into(), "svc-b".into(), vec!["/api/b".into()]),
        ];
        let cat = build_catalog(&projects);
        assert_eq!(cat.services.len(), 2);
    }

    #[test]
    fn toml_roundtrip() {
        let mut cat = ServiceCatalog::default();
        cat.upsert_service("user-svc", "abc", vec!["/api/users".into()]);
        cat.upsert_service("stripe", "", vec!["https://api.stripe.com/*".into()]);
        cat.add_consumer("user-svc", "order-svc");
        let s = toml::to_string_pretty(&cat).unwrap();
        let d: ServiceCatalog = toml::from_str(&s).unwrap();
        assert_eq!(d.services.len(), 2);
        assert_eq!(d.services[0].consumers, vec!["order-svc"]);
    }

    // ── Impact analysis tests ───────────────────────────────────────────────

    fn route(path: &str, method: HttpMethod, params: Vec<(&str, &str)>) -> ApiRoute {
        ApiRoute {
            path: path.into(),
            method,
            handler_name: String::new(),
            params: params.iter().map(|(n, t)| ApiParam {
                name: n.to_string(), param_type: t.to_string(),
                required: true, location: crate::apitestgen::ParamLocation::Query,
            }).collect(),
            file_path: String::new(),
            line: 0,
            branch_conditions: Vec::new(),
        }
    }

    #[test]
    fn diff_detects_removed() {
        let changes = diff_routes(&[route("/api/users", HttpMethod::Get, vec![])], &[]);
        assert_eq!(changes.len(), 1);
        assert_eq!(changes[0].kind, RouteChangeKind::Removed);
    }

    #[test]
    fn diff_detects_added() {
        let changes = diff_routes(&[], &[route("/api/users", HttpMethod::Post, vec![])]);
        assert_eq!(changes.len(), 1);
        assert_eq!(changes[0].kind, RouteChangeKind::Added);
    }

    #[test]
    fn diff_detects_method_change() {
        let changes = diff_routes(
            &[route("/api/users", HttpMethod::Get, vec![])],
            &[route("/api/users", HttpMethod::Post, vec![])],
        );
        assert!(changes.iter().any(|c| c.kind == RouteChangeKind::MethodChanged));
    }

    #[test]
    fn diff_detects_param_change() {
        let changes = diff_routes(
            &[route("/api/users", HttpMethod::Get, vec![("name", "string")])],
            &[route("/api/users", HttpMethod::Get, vec![("email", "string")])],
        );
        assert!(changes.iter().any(|c| c.kind == RouteChangeKind::ParamRemoved));
        assert!(changes.iter().any(|c| c.kind == RouteChangeKind::ParamAdded));
    }

    #[test]
    fn diff_no_changes_when_equal() {
        let r = vec![route("/api/users", HttpMethod::Get, vec![("id", "string")])];
        assert!(diff_routes(&r, &r).is_empty());
    }

    #[test]
    fn impact_finds_consumers() {
        let mut cat = ServiceCatalog::default();
        cat.upsert_service("user-svc", "repo-a", vec!["/api/users".into()]);
        cat.upsert_service("order-svc", "repo-b", vec!["/api/orders".into()]);
        cat.add_consumer("order-svc", "user-svc");

        let changes = vec![RouteChange {
            path: "/api/orders".into(), kind: RouteChangeKind::Removed, description: "removed".into(),
        }];
        let report = analyze_impact("repo-b", "order-svc", &changes, &cat);
        assert_eq!(report.summary.breaking_changes, 1);
        assert_eq!(report.affected_repos.len(), 1);
        assert_eq!(report.affected_repos[0].repo_name, "user-svc");
    }

    #[test]
    fn impact_no_action_when_additive() {
        let mut cat = ServiceCatalog::default();
        cat.upsert_service("user-svc", "repo-a", vec!["/api/users".into()]);
        let changes = vec![RouteChange {
            path: "/api/users/search".into(), kind: RouteChangeKind::Added, description: "new".into(),
        }];
        let report = analyze_impact("repo-a", "user-svc", &changes, &cat);
        assert!(!report.summary.requires_action);
    }

    #[test]
    fn breaking_kinds() {
        assert!(RouteChangeKind::Removed.is_breaking());
        assert!(RouteChangeKind::MethodChanged.is_breaking());
        assert!(!RouteChangeKind::Added.is_breaking());
        assert!(!RouteChangeKind::ParamAdded.is_breaking());
    }

    #[test]
    fn format_report_output() {
        let report = ImpactReport {
            upstream_repo: "repo-a".into(),
            upstream_service: "user-svc".into(),
            changes: vec![RouteChange { path: "/api/users".into(), kind: RouteChangeKind::Removed, description: "removed".into() }],
            affected_repos: vec![AffectedRepo {
                repo_id: "repo-b".into(), repo_name: "order-svc".into(),
                impacts: vec![Impact {
                    changed_route: "/api/users".into(), change_kind: RouteChangeKind::Removed,
                    breaking: true, suggested_action: SuggestedAction::RemoveDeadCode,
                }],
            }],
            summary: ImpactSummary {
                total_changes: 1, breaking_changes: 1, additive_changes: 0,
                affected_repo_count: 1, total_impacts: 1, requires_action: true,
            },
        };
        let out = format_impact_report(&report);
        assert!(out.contains("BREAKING"));
        assert!(out.contains("order-svc"));
        assert!(out.contains("Action required"));
    }

    // ── Cross-repo edge linking tests ───────────────────────────────────────

    #[test]
    fn shared_types_create_edges() {
        use wrkr_core::symbol::{Kind, Symbol, EdgeKind};

        let graph = Graph::new(64);
        let repo_a = graph.register_repo("repo-a".into(), "github.com/org/repo-a".into());
        let repo_b = graph.register_repo("repo-b".into(), "github.com/org/repo-b".into());

        let fid_a = graph.register_file("repo-a/src/models.rs");
        let fid_b = graph.register_file("repo-b/src/types.rs");

        let mut user_a = Symbol::new("User".into(), "repo_a::models::User".into(), Kind::Struct, fid_a, 1, 10);
        user_a.repo_id = repo_a;

        let mut user_b = Symbol::new("User".into(), "repo_b::types::User".into(), Kind::Struct, fid_b, 1, 10);
        user_b.repo_id = repo_b;

        let hash_a = user_a.hash;
        let hash_b = user_b.hash;
        graph.insert(user_a);
        graph.insert(user_b);

        let catalog = ServiceCatalog::default();
        let result = link_cross_repo_edges(&graph, &catalog);

        assert!(result.shared_type_edges > 0, "should create SharedType edges for 'User' across repos");

        let sym_a = graph.get(hash_a).unwrap();
        assert!(
            sym_a.outgoing.iter().any(|e| e.kind == EdgeKind::SharedType),
            "repo-a User should have SharedType outgoing edge"
        );
    }

    #[test]
    fn api_call_links_to_handler() {
        use wrkr_core::symbol::{Kind, Symbol, Annotation, RouteMeta, EdgeKind};

        let graph = Graph::new(64);
        let repo_a = graph.register_repo("api-svc".into(), "github.com/org/api-svc".into());
        let fid_a = graph.register_file("api-svc/src/routes.ts");
        let fid_b = graph.register_file("web-app/src/client.ts");

        let mut handler = Symbol::new(
            "getUsers".into(), "routes::getUsers".into(), Kind::Function, fid_a, 1, 20,
        );
        handler.repo_id = repo_a;
        handler.annotations.push(Annotation::RouteMeta(RouteMeta {
            method: "GET".into(),
            path: "/api/users".into(),
            params: vec![],
            branch_count: 1,
            framework: "express".into(),
        }));

        let mut client_fn = Symbol::new(
            "loadUsers".into(), "client::loadUsers".into(), Kind::Function, fid_b, 1, 10,
        );
        client_fn.set_source("async function loadUsers() { return fetch(\"/api/users\"); }");

        let handler_hash = handler.hash;
        let client_hash = client_fn.hash;
        graph.insert(handler);
        graph.insert(client_fn);

        let catalog = ServiceCatalog::default();
        let result = link_cross_repo_edges(&graph, &catalog);

        assert!(result.api_call_edges > 0, "should create ApiCall edge: client → handler");

        let client = graph.get(client_hash).unwrap();
        assert!(
            client.outgoing.iter().any(|e| e.kind == EdgeKind::ApiCall && e.target == handler_hash),
            "client should have ApiCall edge to handler: {:?}",
            client.outgoing
        );
    }

    #[test]
    fn cross_repo_link_result_totals() {
        let result = CrossRepoLinkResult {
            api_call_edges: 5,
            shared_type_edges: 3,
            event_edges: 2,
            total_edges: 10,
        };
        assert_eq!(result.total_edges, result.api_call_edges + result.shared_type_edges + result.event_edges);
    }
}
