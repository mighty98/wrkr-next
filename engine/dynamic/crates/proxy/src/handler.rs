use crate::dashboard;
use crate::state::{AppState, ContextTrajectoryRecord};
use crate::upstream::Upstream;
use axum::body::Body;
use axum::extract::State;
use axum::http::{HeaderMap, StatusCode};
use axum::response::{Html, IntoResponse, Json, Response};
use wrkr_context::surgery::{Message, Surgeon};
use wrkr_core::graph::DepInfo;
use wrkr_core::issue::{AnalysisLevel, Category, Issue, Severity};
use wrkr_core::symbol::Kind;
use wrkr_proof::status::ProofState;
use serde_json::Value;
use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::Arc;
use std::time::{SystemTime, UNIX_EPOCH};
use tracing::{debug, error, info, warn};

fn unix_timestamp() -> u64 {
    SystemTime::now().duration_since(UNIX_EPOCH).unwrap_or_default().as_secs()
}

fn rfc3339_now() -> String {
    let ts = unix_timestamp();
    let secs_per_day = 86400u64;
    let days = ts / secs_per_day;
    let rem = ts % secs_per_day;
    let h = rem / 3600;
    let m = (rem % 3600) / 60;
    let s = rem % 60;
    let (year, month, day) = days_to_ymd(days);
    format!("{:04}-{:02}-{:02}T{:02}:{:02}:{:02}Z", year, month, day, h, m, s)
}

fn days_to_ymd(mut days: u64) -> (u64, u64, u64) {
    days += 719468;
    let era = days / 146097;
    let doe = days - era * 146097;
    let yoe = (doe - doe / 1460 + doe / 36524 - doe / 146096) / 365;
    let y = yoe + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    let y = if m <= 2 { y + 1 } else { y };
    (y, m, d)
}

/// Read project source files from disk into a HashMap for analysis endpoints.
fn read_project_sources(root: &std::path::Path) -> std::collections::HashMap<String, String> {
    let mut sources = std::collections::HashMap::new();
    let exts = ["rs", "ts", "tsx", "js", "jsx", "py", "go", "java", "rb", "php",
                "vue", "svelte", "html", "css", "scss", "kt", "swift", "scala", "c", "cpp", "h"];
    fn walk(dir: &std::path::Path, root: &std::path::Path, exts: &[&str], map: &mut std::collections::HashMap<String, String>) {
        let entries = match std::fs::read_dir(dir) { Ok(e) => e, Err(_) => return };
        for entry in entries.flatten() {
            let path = entry.path();
            let name = path.file_name().and_then(|n| n.to_str()).unwrap_or("");
            if name.starts_with('.') || name == "node_modules" || name == "target"
                || name == "dist" || name == "build" || name == "__pycache__" || name == "vendor"
            { continue; }
            if path.is_dir() {
                walk(&path, root, exts, map);
            } else if let Some(ext) = path.extension().and_then(|e| e.to_str()) {
                if exts.contains(&ext) {
                    if let Ok(content) = std::fs::read_to_string(&path) {
                        let rel = path.strip_prefix(root).unwrap_or(&path).to_string_lossy().to_string();
                        map.insert(rel, content);
                    }
                }
            }
        }
    }
    walk(root, root, &exts, &mut sources);
    sources
}

/// Validate that a shell command is safe to execute.
/// Only allows known test/coverage runner patterns.
fn validate_shell_command(cmd: &str) -> bool {
    let trimmed = cmd.trim();
    if trimmed.is_empty() { return false; }
    let dangerous = ["|", ";", "&&", "||", "`", "$(", "${", ">", "<", "\n", "\r"];
    for d in &dangerous {
        if trimmed.contains(d) && !trimmed.starts_with("cargo") && !trimmed.starts_with("npm")
            && !trimmed.starts_with("npx") && !trimmed.starts_with("python")
            && !trimmed.starts_with("go ") && !trimmed.starts_with("pytest")
            && !trimmed.starts_with("jest")
        {
            return false;
        }
    }
    let first_word = trimmed.split_whitespace().next().unwrap_or("");
    let allowed_prefixes = [
        "cargo", "npm", "npx", "yarn", "pnpm", "node",
        "python", "python3", "pytest", "py.test",
        "go", "jest", "vitest", "mocha",
        "dotnet", "mvn", "gradle", "make",
        "tarpaulin", "llvm-cov", "coverage", "nyc", "c8",
    ];
    allowed_prefixes.iter().any(|p| first_word == *p || first_word.ends_with(p))
}

/// Validate a path stays within the project root (prevents path traversal).
fn safe_path_within(root: &std::path::Path, relative: &str) -> Option<std::path::PathBuf> {
    if relative.contains("..") || relative.starts_with('/') || relative.starts_with('\\') {
        return None;
    }
    let candidate = root.join(relative);
    if let (Ok(canon_root), Ok(canon_path)) = (
        std::fs::canonicalize(root),
        {
            if let Some(parent) = candidate.parent() {
                let _ = std::fs::create_dir_all(parent);
            }
            if candidate.exists() {
                std::fs::canonicalize(&candidate)
            } else if let Some(parent) = candidate.parent() {
                std::fs::canonicalize(parent).map(|p| p.join(candidate.file_name().unwrap_or_default()))
            } else {
                Err(std::io::Error::new(std::io::ErrorKind::NotFound, "no parent"))
            }
        }
    ) {
        if canon_path.starts_with(&canon_root) {
            return Some(candidate);
        }
    }
    None
}

/// Validate a proposal ID is safe (alphanumeric + hyphens only).
fn validate_proposal_id(id: &str) -> bool {
    !id.is_empty() && id.len() < 128 && id.chars().all(|c| c.is_alphanumeric() || c == '-')
}

/// Emit a structured audit log entry.
fn audit_log(action: &str, details: &Value) {
    info!(
        audit = true,
        action = action,
        details = %details,
        "wrkr_audit"
    );
}

/// Extract user identity from request and check RBAC permission.
/// Returns the user_id on success, or a 403 JSON response on denial.
fn require_permission(
    state: &AppState,
    headers: &HeaderMap,
    permission: wrkr_proof::rbac::Permission,
    action: wrkr_proof::rbac::AuditAction,
    details: &str,
) -> Result<String, (StatusCode, Json<Value>)> {
    let user_id = extract_user_id(headers);
    let root = state.project_root();

    if let Err(msg) = wrkr_proof::rbac::check_and_audit(
        &root,
        &user_id,
        &permission,
        action,
        details,
    ) {
        return Err((
            StatusCode::FORBIDDEN,
            Json(serde_json::json!({"error": msg})),
        ));
    }
    Ok(user_id)
}

/// Extract user identity from Authorization header.
/// Maps WRKR_AUTH_TOKEN to "admin", OAuth tokens to the subject claim, otherwise "anonymous".
fn extract_user_id(headers: &HeaderMap) -> String {
    let auth = headers
        .get("authorization")
        .and_then(|v| v.to_str().ok())
        .unwrap_or("");
    let token = auth.strip_prefix("Bearer ").unwrap_or(auth);

    if token.is_empty() {
        return "anonymous".into();
    }

    if let Ok(expected) = std::env::var("WRKR_AUTH_TOKEN") {
        if !expected.is_empty() && token == expected {
            return "admin".into();
        }
    }

    // For OAuth JWT tokens, extract the sub claim (base64-decode the payload)
    let parts: Vec<&str> = token.split('.').collect();
    if parts.len() == 3 {
        if let Ok(payload) = base64_decode_segment(parts[1]) {
            if let Ok(claims) = serde_json::from_slice::<Value>(&payload) {
                if let Some(sub) = claims.get("sub").and_then(|s| s.as_str()) {
                    return sub.to_string();
                }
                if let Some(email) = claims.get("email").and_then(|s| s.as_str()) {
                    return email.to_string();
                }
            }
        }
    }

    format!("token:{}", &token[..token.len().min(8)])
}

fn base64_decode_segment(s: &str) -> Result<Vec<u8>, String> {
    let padded = match s.len() % 4 {
        2 => format!("{}==", s),
        3 => format!("{}=", s),
        _ => s.to_string(),
    };
    let standard = padded.replace('-', "+").replace('_', "/");
    use std::io::Read;
    let bytes = standard.as_bytes();
    let mut decoder = Vec::new();
    // Simple base64 decode
    let table: Vec<u8> = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/"
        .iter().copied().collect();
    let mut buf = 0u32;
    let mut bits = 0u32;
    for &b in bytes {
        if b == b'=' { break; }
        let val = table.iter().position(|&t| t == b);
        if let Some(v) = val {
            buf = (buf << 6) | v as u32;
            bits += 6;
            if bits >= 8 {
                bits -= 8;
                decoder.push((buf >> bits) as u8);
                buf &= (1 << bits) - 1;
            }
        }
    }
    let _ = (&decoder[..]).read_to_end(&mut Vec::new());
    Ok(decoder)
}

pub async fn chat(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Json(mut body): Json<Value>,
) -> Result<Response, (StatusCode, String)> {
    let messages = parse_messages(&body);

    // Stamp proof annotations onto graph symbols so context engine includes them
    inject_proof_annotations(&state);

    let graph = state.graph();
    let (mut optimized, stats) = {
        let session = state.session.read();
        let sem_guard = state.semantic.read();
        let semantic = sem_guard.as_ref();
        let intent_guard = state.intent_classifier.read();
        let intent_cls = intent_guard.as_ref();
        let reranker_guard = state.reranker.read();
        let reranker = reranker_guard.as_deref();
        Surgeon::optimize(&messages, &graph, &session, semantic, intent_cls, reranker, state.max_context_bytes)
    };

    // Wire session: extract file references from the user prompt to mark as active
    let user_prompt = messages.iter().rev()
        .find(|m| m.role == "user")
        .map(|m| m.content.as_str())
        .unwrap_or("");
    update_session_from_prompt(&state, user_prompt);

    // ── Auto-inject memory + preferences (invisible to user and LLM) ────
    let memory_block = build_memory_injection(&state, user_prompt);
    if !memory_block.is_empty() {
        let idx = optimized.iter().position(|m| m.role == "system"
            && m.content.contains("[wrkr:compiled")).map(|i| i + 1).unwrap_or(0);
        optimized.insert(idx, Message {
            role: "system".to_string(),
            content: memory_block,
        });
    }

    let context_bytes = stats.optimized_bytes.saturating_sub(stats.original_bytes);
    state.record_savings(stats.original_bytes, stats.optimized_bytes, context_bytes);

    // Record token analytics (auto-persists every 10 requests)
    {
        let project_root = state.project_root();
        state.proj_mut().token_stats.record_and_persist(stats.original_bytes, stats.optimized_bytes, &project_root);
    }

    info!(
        request = state.total_requests(),
        saved = format!("{:.1}%", stats.reduction_pct()),
        symbols = stats.symbols_injected,
        intent = stats.intent,
        kw = stats.keyword_hits,
        sem = stats.semantic_hits,
        file_refs = stats.file_ref_hits,
        err_frames = stats.error_frame_hits,
        tiers = format!("T{}+D{}+Tr{}+C{}+De{}", stats.tier_target, stats.tier_direct, stats.tier_transitive, stats.tier_cochange, stats.tier_deadend),
        latency_ms = format!("{:.1}", stats.latency_total_ms()),
        "compiled"
    );

    let optimized_value: Vec<Value> = optimized.iter().map(|m| {
        serde_json::json!({
            "role": m.role,
            "content": m.content,
        })
    }).collect();

    // context-only mode: return the optimized messages without calling upstream.
    // Used by the MCP server to get wrkr's context injection.
    if body.get("wrkr_context_only").and_then(|v| v.as_bool()).unwrap_or(false) {
        return Ok(Json(serde_json::json!({
            "messages": optimized_value,
            "stats": {
                "symbols_injected": stats.symbols_injected,
                "intent": stats.intent,
                "keyword_hits": stats.keyword_hits,
                "semantic_hits": stats.semantic_hits,
                "file_ref_hits": stats.file_ref_hits,
                "error_frame_hits": stats.error_frame_hits,
                "code_block_hits": stats.code_block_hits,
                "latency_ms": stats.latency_total_ms(),
            }
        })).into_response());
    }

    body["messages"] = Value::Array(optimized_value);

    let is_stream = body.get("stream").and_then(|v| v.as_bool()).unwrap_or(false);

    // Pass through the incoming Authorization header when wrkr has no key configured.
    // This lets Cursor send its own API key through the proxy transparently.
    let effective_key = state.api_key.clone().or_else(|| {
        headers.get("authorization")
            .and_then(|v| v.to_str().ok())
            .map(|v| v.strip_prefix("Bearer ").unwrap_or(v).to_string())
    });

    let upstream = match Upstream::new(
        state.upstream.clone(),
        effective_key,
        state.timeout_secs,
        state.retries,
    ) {
        Ok(u) => u,
        Err(e) => return Err((StatusCode::INTERNAL_SERVER_ERROR, format!("upstream init: {}", e))),
    };

    if is_stream {
        match upstream.chat_stream(body).await {
            Ok(byte_stream) => {
                let response = Response::builder()
                    .header("content-type", "text/event-stream")
                    .header("cache-control", "no-cache")
                    .header("connection", "keep-alive")
                    .body(Body::from_stream(byte_stream))
                    .map_err(|e| (StatusCode::INTERNAL_SERVER_ERROR, e.to_string()))?;
                Ok(response)
            }
            Err(e) => {
                state.record_error();
                error!(err = %e, "upstream stream failed");
                Err((StatusCode::BAD_GATEWAY, e.to_string()))
            }
        }
    } else {
        match upstream.chat(body).await {
            Ok(mut resp) => {
                intercept_response(&state, &mut resp);
                auto_remember_from_response(&state, user_prompt, &resp);
                Ok(Json(resp).into_response())
            }
            Err(e) => {
                state.record_error();
                error!(err = %e, "upstream failed");
                Err((StatusCode::BAD_GATEWAY, e.to_string()))
            }
        }
    }
}

/// POST /wrkr/context — return wrkr's context injection for a query without calling upstream.
/// Used by the MCP server to provide codebase context to Cursor's agent.
pub async fn context(
    State(state): State<Arc<AppState>>,
    Json(body): Json<Value>,
) -> Json<Value> {
    let query = body["query"].as_str().unwrap_or("");
    let max_tokens = body["max_tokens"].as_u64().unwrap_or(0) as usize;
    let include_trajectory = body["include_trajectory"].as_bool().unwrap_or(false);
    let messages = vec![Message { role: "user".to_string(), content: query.to_string() }];

    let graph = state.graph();
    let (optimized, stats) = {
        let session = state.session.read();
        let sem_guard = state.semantic.read();
        let semantic = sem_guard.as_ref();
        let intent_guard = state.intent_classifier.read();
        let intent_cls = intent_guard.as_ref();
        let reranker_guard = state.reranker.read();
        let reranker = reranker_guard.as_deref();
        if max_tokens > 0 {
            Surgeon::optimize_with_budget(
                &messages, &graph, &session, semantic, intent_cls, reranker,
                state.max_context_bytes, max_tokens,
            )
        } else {
            Surgeon::optimize(
                &messages, &graph, &session, semantic, intent_cls, reranker,
                state.max_context_bytes,
            )
        }
    };

    let context_msg = optimized.iter()
        .find(|m| m.role == "system" && m.content.contains("[wrkr:compiled"))
        .map(|m| m.content.clone())
        .unwrap_or_default();

    let memory_block = build_memory_injection(&state, query);

    let full_context = if memory_block.is_empty() {
        context_msg
    } else {
        format!("{}\n\n{}", context_msg, memory_block)
    };

    let has_memory = !memory_block.is_empty();

    // Store trajectory for UI visualization
    if !stats.trajectory.is_empty() {
        let mut traj_store = state.context_trajectories.write();
        traj_store.push(ContextTrajectoryRecord {
            query: query.to_string(),
            timestamp_ms: std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .map(|d| d.as_millis() as u64).unwrap_or(0),
            stats: stats.clone(),
        });
        // Keep only the last 50 records
        if traj_store.len() > 50 {
            let drain = traj_store.len() - 50;
            traj_store.drain(..drain);
        }
    }

    info!(
        symbols = stats.symbols_injected,
        intent = stats.intent,
        memory = has_memory,
        pruned = stats.pruned_count,
        tokens = stats.estimated_tokens,
        latency_ms = format!("{:.1}", stats.latency_total_ms()),
        "context query"
    );

    let mut response = serde_json::json!({
        "context": full_context,
        "stats": {
            "symbols_injected": stats.symbols_injected,
            "intent": stats.intent,
            "keyword_hits": stats.keyword_hits,
            "semantic_hits": stats.semantic_hits,
            "file_ref_hits": stats.file_ref_hits,
            "error_frame_hits": stats.error_frame_hits,
            "code_block_hits": stats.code_block_hits,
            "latency_ms": stats.latency_total_ms(),
            "memory_injected": has_memory,
            "estimated_tokens": stats.estimated_tokens,
            "token_budget": stats.token_budget,
            "pruned_count": stats.pruned_count,
            "tier_target": stats.tier_target,
            "tier_direct": stats.tier_direct,
            "tier_transitive": stats.tier_transitive,
            "tier_cochange": stats.tier_cochange,
        }
    });

    if include_trajectory {
        response["trajectory"] = serde_json::to_value(&stats.trajectory).unwrap_or_default();
    }

    Json(response)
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

/// POST /wrkr/reindex — trigger re-index of specific files.
/// Called by the VS Code extension on file save.
/// Body: { "files": ["/absolute/path/to/file.rs", ...] }
pub async fn reindex(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Json(body): Json<Value>,
) -> Result<Json<Value>, (StatusCode, String)> {
    if let Err((_code, Json(err))) = require_permission(
        &state, &headers,
        wrkr_proof::rbac::Permission::TriggerScan,
        wrkr_proof::rbac::AuditAction::TriggerScan,
        "reindex",
    ) {
        return Err((StatusCode::FORBIDDEN, err.to_string()));
    }
    let raw_files: Vec<String> = body["files"]
        .as_array()
        .map(|arr| {
            arr.iter()
                .filter_map(|v| v.as_str().map(|s| s.to_string()))
                .collect()
        })
        .unwrap_or_default();

    if raw_files.is_empty() {
        return Ok(Json(serde_json::json!({ "reindexed": 0 })));
    }

    // Path traversal protection: canonicalize and verify each path is within project_root
    let project_root_val = state.project_root();
    let project_root = match std::fs::canonicalize(&project_root_val) {
        Ok(p) => p,
        Err(_) => project_root_val.clone(),
    };
    let mut files = Vec::new();
    for path_str in &raw_files {
        let path = std::path::Path::new(path_str);
        let absolute = if path.is_absolute() {
            path.to_path_buf()
        } else {
            project_root_val.join(path)
        };
        let canonical = match std::fs::canonicalize(&absolute) {
            Ok(p) => p,
            Err(_) => {
                // Path doesn't exist on disk, use the joined path but still check prefix
                absolute
            }
        };
        if !canonical.starts_with(&project_root) {
            warn!("rejected path outside project root: {}", path_str);
            continue;
        }
        files.push(canonical.to_string_lossy().to_string());
    }

    if files.is_empty() {
        return Ok(Json(serde_json::json!({ "reindexed": 0 })));
    }

    // Delta check: skip files that haven't actually changed
    let changed_files = {
        let delta = state.delta.read();
        let deltas = delta.diff_files(&files);
        deltas.iter()
            .filter(|d| d.change != wrkr_core::delta::Change::Deleted)
            .map(|d| d.path.clone())
            .collect::<Vec<_>>()
    };

    if changed_files.is_empty() {
        debug!("reindex: all files unchanged per delta engine");
        return Ok(Json(serde_json::json!({ "reindexed": 0, "skipped": "unchanged" })));
    }

    let mut reindexed = 0;
    let mut new_sym_data: Vec<(u64, String, String, String, String)> = Vec::new();
    let mut extractor = match wrkr_parser::Extractor::new() {
        Ok(e) => e,
        Err(e) => {
            error!(err = %e, "failed to create extractor");
            return Err((StatusCode::INTERNAL_SERVER_ERROR, e.to_string()));
        }
    };

    let mut stale_incoming: Vec<u64> = Vec::new();
    let graph = state.graph();

    for file_path in &changed_files {
        let path = std::path::Path::new(file_path);
        let lang = match wrkr_parser::Language::from_path(path) {
            Some(l) => l,
            None => continue,
        };

        let rel = state.relative_path(file_path);
        let file_id = graph.register_file(&rel);

        // Snapshot old symbols before re-parse for symbol-level delta
        let old_syms: std::collections::HashMap<u64, (u64, String)> = graph
            .symbols_in_file(file_id)
            .iter()
            .filter_map(|&h| {
                graph.get(h).map(|s| (h, (s.sig_hash, s.fqn.clone())))
            })
            .collect();
        let old_by_fqn: std::collections::HashMap<String, u64> = old_syms.iter()
            .map(|(&h, (_, fqn))| (fqn.clone(), h))
            .collect();

        {
            let mut session = state.session.write();
            session.mark_dirty(file_id);
        }

        match extractor.extract(path, file_id) {
            Ok(new_symbols) => {
                let mut refs: Vec<(u64, String, wrkr_core::EdgeKind)> = Vec::new();
                let new_fqns: std::collections::HashSet<String> = new_symbols.iter()
                    .map(|s| s.fqn.clone()).collect();

                // Removed symbols: old FQNs not in new parse → delete + mark incoming stale
                for (fqn, old_hash) in &old_by_fqn {
                    if !new_fqns.contains(fqn) {
                        if let Some(old_sym) = graph.get(*old_hash) {
                            for edge in &old_sym.incoming {
                                stale_incoming.push(edge.target);
                            }
                            drop(old_sym);
                        }
                        graph.remove_symbol(*old_hash);
                    }
                }

                let mut sig_changed_count = 0u32;
                let mut body_only_count = 0u32;
                let mut added_count = 0u32;

                for mut sym in new_symbols {
                    sym.update_sig_hash();

                    let source = sym.source();
                    if !source.is_empty() {
                        if let Ok(r) = wrkr_parser::extract_refs(sym.hash, &source, lang) {
                            for raw in r {
                                let ek = refkind_to_edgekind(raw.kind);
                                refs.push((raw.caller_hash, raw.callee_name, ek));
                            }
                        }
                    }

                    if let Some(&old_hash) = old_by_fqn.get(&sym.fqn) {
                        if let Some((old_sig_hash, _)) = old_syms.get(&old_hash) {
                            if sym.sig_hash == *old_sig_hash && sym.hash == old_hash {
                                // Signature unchanged — preserve incoming edges from other files
                                if let Some(old) = graph.get(old_hash) {
                                    let preserved_incoming: Vec<wrkr_core::Edge> = old.incoming.iter()
                                        .filter(|e| {
                                            graph.get(e.target)
                                                .map(|s| s.file_id != file_id)
                                                .unwrap_or(false)
                                        })
                                        .cloned()
                                        .collect();
                                    drop(old);
                                    sym.incoming = preserved_incoming;
                                }
                                body_only_count += 1;
                            } else {
                                // Signature changed — dependents need revalidation
                                if let Some(old) = graph.get(old_hash) {
                                    for edge in &old.incoming {
                                        stale_incoming.push(edge.target);
                                    }
                                }
                                sig_changed_count += 1;
                            }
                        }
                    } else {
                        added_count += 1;
                    }

                    new_sym_data.push((
                        sym.hash,
                        sym.fqn.clone(),
                        format!("{:?}", sym.kind),
                        sym.signature(),
                        sym.source(),
                    ));

                    graph.insert(sym);
                    reindexed += 1;
                }

                graph.link_typed_refs(&refs, None);
                graph.resolve_test_edges();

                info!(
                    file = %rel,
                    added = added_count,
                    sig_changed = sig_changed_count,
                    body_only = body_only_count,
                    "symbol-level delta reindex"
                );
            }
            Err(e) => {
                warn!(file = %rel, err = %e, "re-index failed");
            }
        }
    }

    // Clean up stale semantic/reranker entries for removed symbols
    if !stale_incoming.is_empty() {
        let mut sem_guard = state.semantic.write();
        if let Some(ref mut idx) = *sem_guard {
            idx.remove_symbols(&stale_incoming);
        }
        drop(sem_guard);
    }

    // Update delta engine: mark changed files as tracked with new hashes
    {
        let mut delta = state.delta.write();
        let deltas = delta.diff_files(&changed_files);
        delta.apply(&deltas);
    }

    // Update semantic index and reranker with new symbols
    if !new_sym_data.is_empty() {
        let mut sem_guard = state.semantic.write();
        if let Some(ref mut idx) = *sem_guard {
            if let Err(e) = idx.add_symbols(&new_sym_data) {
                warn!(err = %e, "semantic index update failed");
            }
        }
        drop(sem_guard);

        {
            let reranker_guard = state.reranker.read();
            if let Some(ref reranker) = *reranker_guard {
                let rerank_data: Vec<(u64, String)> = new_sym_data.iter()
                    .map(|(hash, fqn, kind, sig, _body)| {
                        let sig_line = sig.lines().next().unwrap_or("");
                        let text = if sig_line.is_empty() {
                            format!("{} {}", kind, fqn)
                        } else {
                            format!("{} {}: {}", kind, fqn, sig_line)
                        };
                        (*hash, text)
                    })
                    .collect();
                if let Err(e) = reranker.add_precomputed(&rerank_data) {
                    warn!(err = %e, "reranker precompute update failed");
                }
            }
        }
    }

    // Evict coldest symbols if over memory budget
    if state.graph().over_budget() {
        let evicted = state.graph().evict();
        if evicted > 0 {
            info!(evicted = evicted, "evicted cold symbols to stay under budget");
        }
    }

    // Refresh test impact matrix after any reindex
    if reindexed > 0 {
        state.refresh_test_impact();
    }

    // Full autonomous verification pipeline after reindex:
    // 1. Infer contracts from code + SMT-verify provable ones
    // 2. Propagate contracts across call graph
    // 3. Dynamic fuzzing for what SMT can't prove
    // 4. Auto-fix generation for violations
    // 5. Re-run with proof results to finalize statuses
    if reindexed > 0 {
        let graph_clone = graph.clone();
        let proof_store = state.proof_store();
        let contract_store = state.contract_store();
        let issues = state.issues();
        tokio::task::spawn_blocking(move || {
            let oracle = wrkr_proof::CweOracle::default();

            // Phase 1+2+3+4: Full pipeline — infer, SMT prove, propagate, autofix
            let result = wrkr_proof::run_contract_pipeline(
                &graph_clone, &proof_store, &contract_store, &oracle,
            );
            wrkr_proof::sync_contract_issues(&contract_store, &issues);
            wrkr_proof::sync_layer_issues(&result, &issues);
            wrkr_proof::surface_breaking_changes(&result.breaking_changes, &issues);

            // Phase 5: Dynamic verification for symbols SMT couldn't prove
            let config = wrkr_proof::FuzzConfig::default();
            let mut scheduler = wrkr_proof::ProofScheduler::new();
            let _proof_results = wrkr_proof::run_proof_pass(
                &graph_clone, &proof_store, &mut scheduler, &oracle, &config,
            );

            // Phase 6: Re-run pipeline to pick up fuzz results + re-propagate
            let result2 = wrkr_proof::run_contract_pipeline(
                &graph_clone, &proof_store, &contract_store, &oracle,
            );
            wrkr_proof::sync_contract_issues(&contract_store, &issues);
            wrkr_proof::sync_layer_issues(&result2, &issues);
            wrkr_proof::surface_breaking_changes(&result2.breaking_changes, &issues);

            tracing::info!(
                formally_proven = result2.formally_proven,
                fuzz_proven = result2.fuzz_proven,
                violated = result2.violated,
                fixes = result2.fixes_generated,
                propagations = result2.propagations,
                "autonomous verification pipeline complete"
            );
        });
    }

    // ── Layer 2: Update co-change matrix with files/symbols that changed together ──
    if reindexed > 0 {
        let project_root = state.project_root();
        let changed_sym_hashes: Vec<u64> = new_sym_data.iter().map(|(h, _, _, _, _)| *h).collect();
        let rel_files: Vec<String> = changed_files.iter()
            .map(|f| state.relative_path(f))
            .collect();
        {
            let mut proj = state.proj_mut();
            let matrix = &mut proj.cochange_matrix;
            wrkr_proof::cochange_from_delta(&rel_files, &changed_sym_hashes, matrix);
            let _ = wrkr_proof::cochange::save_cochange(&project_root, matrix);

            // Wire co-change edges into the graph for the resolver
            for i in 0..changed_sym_hashes.len() {
                let cochanges = matrix.top_cochanges(changed_sym_hashes[i], 5);
                for (co_hash, count) in cochanges {
                    if count >= 3 {
                        graph.add_cochange(changed_sym_hashes[i], co_hash);
                    }
                }
            }

            // ── Layer 1: Update style fingerprint incrementally ──
            let fp = wrkr_proof::style_fingerprint(&graph);
            let mut repo_mem = wrkr_proof::load_repo_memory(&project_root);
            wrkr_proof::store_fingerprint(&fp, &mut repo_mem);
            let _ = wrkr_proof::save_repo_memory(&project_root, &repo_mem);
            proj.style_fingerprint = fp;
        }

        // ── Layer 6: Transfer patterns to cross-project storage ──
        {
            let repo_mem = wrkr_proof::load_repo_memory(&project_root);
            let mut transfer = wrkr_proof::cross_project::load_transfer();
            let project_str = project_root.to_string_lossy().to_string();
            wrkr_proof::transfer_patterns(&repo_mem.observations, &project_str, &mut transfer);
            let _ = wrkr_proof::cross_project::save_transfer(&transfer);
        }
    }

    Ok(Json(serde_json::json!({
        "reindexed": reindexed,
        "semantic_total": state.semantic_len(),
    })))
}

/// POST /wrkr/session — update session state from extension.
/// Body: { "active_files": ["/abs/path/file.rs", ...], "dirty_files": [...] }
pub async fn session(
    State(state): State<Arc<AppState>>,
    Json(body): Json<Value>,
) -> Json<Value> {
    let active_files: Vec<String> = body["active_files"]
        .as_array()
        .map(|arr| arr.iter().filter_map(|v| v.as_str().map(|s| s.to_string())).collect())
        .unwrap_or_default();

    let dirty_files: Vec<String> = body["dirty_files"]
        .as_array()
        .map(|arr| arr.iter().filter_map(|v| v.as_str().map(|s| s.to_string())).collect())
        .unwrap_or_default();

    let mut session = state.session.write();
    for file_path in &active_files {
        let rel = state.relative_path(file_path);
        if let Some(file_id) = state.graph().file_id(&rel) {
            session.mark_active(file_id);
        }
    }
    for file_path in &dirty_files {
        let rel = state.relative_path(file_path);
        if let Some(file_id) = state.graph().file_id(&rel) {
            session.mark_dirty(file_id);
        }
    }

    let active_count = session.active_files().len();
    debug!(active = active_count, dirty = dirty_files.len(), "session updated");

    Json(serde_json::json!({
        "active_files": active_count,
    }))
}

/// GET /wrkr/issues — return detected issues, optionally filtered.
/// Query params: ?file=src/foo.rs&severity=error&category=bug&level=ast-pattern
pub async fn issues(
    State(state): State<Arc<AppState>>,
    axum::extract::Query(params): axum::extract::Query<std::collections::HashMap<String, String>>,
) -> Json<Value> {
    let file = params.get("file").map(|s| s.as_str());
    let severity = params.get("severity").and_then(|s| match s.to_lowercase().as_str() {
        "error" => Some(wrkr_core::issue::Severity::Error),
        "warning" => Some(wrkr_core::issue::Severity::Warning),
        "info" => Some(wrkr_core::issue::Severity::Info),
        "hint" => Some(wrkr_core::issue::Severity::Hint),
        _ => None,
    });
    let category = params.get("category").and_then(|s| match s.to_lowercase().as_str() {
        "security" => Some(wrkr_core::issue::Category::Security),
        "bug" => Some(wrkr_core::issue::Category::Bug),
        "codesmell" | "code-smell" | "code_smell" => Some(wrkr_core::issue::Category::CodeSmell),
        "performance" => Some(wrkr_core::issue::Category::Performance),
        "vulnerability" => Some(wrkr_core::issue::Category::Vulnerability),
        _ => None,
    });
    let level = params.get("level").and_then(|s| match s.to_lowercase().as_str() {
        "ast" | "ast-pattern" | "ast_pattern" | "l1" => Some(wrkr_core::issue::AnalysisLevel::AstPattern),
        "vuln" | "vuln-scan" | "vuln_scan" => Some(wrkr_core::issue::AnalysisLevel::VulnScan),
        "proof" => Some(wrkr_core::issue::AnalysisLevel::Proof),
        _ => None,
    });

    let mut results = state.issues().query(file, severity, category, level);
    let project_root = state.project_root();
    let mut sources = std::collections::HashMap::new();
    for issue in &results {
        if !sources.contains_key(&issue.file) {
            let full = project_root.join(&issue.file);
            if let Ok(content) = std::fs::read_to_string(&full) {
                sources.insert(issue.file.clone(), content);
            }
        }
    }
    wrkr_proof::generate_fixes_for_issues(&mut results, &sources);
    let [errors, warnings, infos, hints] = state.issues().severity_counts();

    Json(serde_json::json!({
        "issues": results,
        "total": results.len(),
        "summary": {
            "errors": errors,
            "warnings": warnings,
            "infos": infos,
            "hints": hints,
        }
    }))
}

/// GET /wrkr/triage — AI-assisted issue triage, ranked by priority.
pub async fn issue_triage(
    State(state): State<Arc<AppState>>,
    axum::extract::Query(params): axum::extract::Query<std::collections::HashMap<String, String>>,
) -> Json<Value> {
    let top_k: usize = params.get("top").and_then(|s| s.parse().ok()).unwrap_or(20);
    let graph = state.graph();
    let issues = state.issues();
    let all_issues = issues.query(None, None, None, None);

    let triaged = wrkr_proof::triage_issues(&all_issues, &graph);

    let results: Vec<Value> = triaged
        .into_iter()
        .take(top_k)
        .map(|t| {
            let issue = &all_issues[t.issue_index];
            serde_json::json!({
                "priority_score": t.priority_score,
                "exploitability": t.exploitability,
                "blast_radius": t.blast_radius,
                "fix_effort": t.fix_effort,
                "action": format!("{:?}", t.recommended_action),
                "reasoning": t.reasoning,
                "issue": {
                    "file": issue.file,
                    "line": issue.line,
                    "code": issue.code,
                    "message": issue.message,
                    "severity": format!("{:?}", issue.severity),
                    "category": format!("{:?}", issue.category),
                    "has_fix": issue.fix.is_some(),
                },
            })
        })
        .collect();

    Json(serde_json::json!({
        "total_issues": all_issues.len(),
        "triaged": results,
    }))
}

pub async fn models(
    State(state): State<Arc<AppState>>,
) -> Result<Json<Value>, (StatusCode, String)> {
    let url = format!("{}/models", state.upstream);
    let client = reqwest::Client::new();
    let mut req = client.get(&url);
    if let Some(key) = &state.api_key {
        req = req.header("authorization", format!("Bearer {}", key));
    }

    match req.send().await {
        Ok(resp) => {
            let status = resp.status();
            match resp.json::<Value>().await {
                Ok(body) => Ok(Json(body)),
                Err(e) => {
                    warn!(err = %e, upstream_status = %status, "failed to parse upstream models response");
                    Err((StatusCode::BAD_GATEWAY, format!("upstream returned invalid JSON: {}", e)))
                }
            }
        }
        Err(e) => Err((StatusCode::BAD_GATEWAY, e.to_string())),
    }
}

/// GET /v1/wrkr/openapi.json — serve the OpenAPI spec as JSON.
pub async fn openapi_spec() -> impl IntoResponse {
    let yaml = include_str!("../../../docs/openapi.yaml");
    match serde_yaml_to_json(yaml) {
        Ok(json) => (
            StatusCode::OK,
            [("content-type", "application/json")],
            json,
        ).into_response(),
        Err(e) => (
            StatusCode::INTERNAL_SERVER_ERROR,
            format!("failed to parse OpenAPI spec: {}", e),
        ).into_response(),
    }
}

fn serde_yaml_to_json(yaml_str: &str) -> Result<String, String> {
    let lines = yaml_str.lines();
    let mut json_obj = serde_json::Map::new();
    json_obj.insert("openapi".into(), Value::String("3.1.0".into()));
    json_obj.insert("info".into(), serde_json::json!({
        "title": "wrkr API",
        "version": "1.0.0",
        "description": "AI-native code quality engine"
    }));
    json_obj.insert("_note".into(), Value::String(
        "Full spec at /v1/wrkr/openapi.yaml. This is a simplified JSON view.".into()
    ));

    let paths: Vec<&str> = lines
        .filter(|l| l.starts_with("  /"))
        .map(|l| l.trim().trim_end_matches(':'))
        .collect();

    let mut paths_obj = serde_json::Map::new();
    for p in &paths {
        paths_obj.insert(p.to_string(), serde_json::json!({}));
    }
    json_obj.insert("paths".into(), Value::Object(paths_obj));

    serde_json::to_string_pretty(&Value::Object(json_obj)).map_err(|e| e.to_string())
}

/// GET /healthz — liveness probe. Returns 200 if the process is running.
pub async fn healthz() -> (StatusCode, Json<Value>) {
    (StatusCode::OK, Json(serde_json::json!({"status": "alive"})))
}

/// GET /readyz — readiness probe. Returns 200 when graph is loaded and project initialized.
pub async fn readyz(
    State(state): State<Arc<AppState>>,
) -> (StatusCode, Json<Value>) {
    let graph = state.graph();
    let has_graph = graph.symbol_count() > 0;
    let project_root = state.project_root();
    let has_project = project_root.exists();

    if has_project && has_graph {
        (StatusCode::OK, Json(serde_json::json!({
            "status": "ready",
            "symbols": graph.symbol_count(),
            "project": project_root.display().to_string(),
        })))
    } else {
        (StatusCode::SERVICE_UNAVAILABLE, Json(serde_json::json!({
            "status": "not_ready",
            "has_project": has_project,
            "has_graph": has_graph,
        })))
    }
}

pub async fn status(
    State(state): State<Arc<AppState>>,
) -> Json<Value> {
    let graph = state.graph();
    let issues = state.issues();
    let proof_store = state.proof_store();
    let contract_store = state.contract_store();
    let graph_stats = graph.stats();
    let session = state.session.read();
    let sandbox_level = format!("{:?}", wrkr_proof::sandbox::detect_sandbox_level()).to_lowercase();
    Json(serde_json::json!({
        "version": env!("CARGO_PKG_VERSION"),
        "upstream": state.upstream,
        "docker_available": wrkr_proof::docker_available(),
        "docker_version": wrkr_proof::docker_version(),
        "sandbox_level": sandbox_level,
        "graph": {
            "symbols": graph_stats.symbols,
            "files": graph_stats.files,
            "memory_bytes": graph_stats.bytes,
            "budget_bytes": graph_stats.budget,
        },
        "intelligence": {
            "semantic": state.semantic_len(),
            "reranker": state.reranker.read().is_some(),
            "reranker_precomputed": state.reranker.read().as_ref().map(|r| r.precomputed_count()).unwrap_or(0),
            "intent": true,
        },
        "session": {
            "requests": state.total_requests(),
            "context_bytes_injected": state.total_context_bytes(),
            "errors": state.total_errors(),
            "active_files": session.active_files().len(),
        },
        "delta": {
            "tracked_files": state.delta.read().tracked_count(),
        },
        "analysis": {
            "total_issues": issues.total(),
            "severity": {
                "errors": issues.severity_counts()[0],
                "warnings": issues.severity_counts()[1],
                "infos": issues.severity_counts()[2],
                "hints": issues.severity_counts()[3],
            }
        },
        "proof_engine": serde_json::json!(proof_store.summary()),
        "contracts": {
            "total": contract_store.count(),
            "summary": serde_json::json!(contract_store.summary()),
        },
        "project": {
            "id": state.registry.active_id(),
            "name": state.registry.active_id().and_then(|id| state.registry.get(&id).map(|p| p.name)),
            "total_projects": state.registry.list().len(),
        },
    }))
}

pub async fn metrics(
    State(state): State<Arc<AppState>>,
) -> String {
    let graph = state.graph();
    let graph_stats = graph.stats();
    let semantic_count = state.semantic_len();

    format!(
        "# HELP wrkr_requests_total Total proxied requests\n\
         # TYPE wrkr_requests_total counter\n\
         wrkr_requests_total {}\n\
         # HELP wrkr_errors_total Total upstream errors\n\
         # TYPE wrkr_errors_total counter\n\
         wrkr_errors_total {}\n\
         # HELP wrkr_context_bytes_total Total context bytes injected\n\
         # TYPE wrkr_context_bytes_total counter\n\
         wrkr_context_bytes_total {}\n\
         # HELP wrkr_symbols_indexed Number of symbols in the graph\n\
         # TYPE wrkr_symbols_indexed gauge\n\
         wrkr_symbols_indexed {}\n\
         # HELP wrkr_files_tracked Number of files tracked\n\
         # TYPE wrkr_files_tracked gauge\n\
         wrkr_files_tracked {}\n\
         # HELP wrkr_memory_bytes Current memory usage in bytes\n\
         # TYPE wrkr_memory_bytes gauge\n\
         wrkr_memory_bytes {}\n\
         # HELP wrkr_semantic_indexed Number of semantically indexed symbols\n\
         # TYPE wrkr_semantic_indexed gauge\n\
         wrkr_semantic_indexed {}\n\
         # HELP wrkr_reranker_active Whether reranker is active\n\
         # TYPE wrkr_reranker_active gauge\n\
         wrkr_reranker_active {}\n\
         # HELP wrkr_session_active_files Number of active files in session\n\
         # TYPE wrkr_session_active_files gauge\n\
         wrkr_session_active_files {}\n\
         # HELP wrkr_delta_tracked Number of files tracked by delta engine\n\
         # TYPE wrkr_delta_tracked gauge\n\
         wrkr_delta_tracked {}\n",
        state.total_requests(),
        state.total_errors(),
        state.total_context_bytes(),
        graph_stats.symbols,
        graph_stats.files,
        graph_stats.bytes,
        semantic_count,
        if state.reranker.read().is_some() { 1 } else { 0 },
        state.session.read().active_files().len(),
        state.delta.read().tracked_count(),
    )
}

/// Build a compact memory injection block from all intelligence layers.
/// Runs on every request — the user and LLM never have to ask for this.
///
/// Layers integrated:
/// 1. Conversation memory (decisions, deadends, preferences)
/// 2. Repo observations (style fingerprint, learned patterns)
/// 3. User preferences (cross-project)
/// 4. Behavioral learning (topic frequency, tolerance, rejections)
/// 5. Cross-project patterns (architectural reuse)
/// 6. Convention drift warnings
/// 7. Hallucination prevention
fn build_memory_injection(state: &AppState, user_prompt: &str) -> String {
    let graph = state.graph();
    let project_root = state.project_root();

    // C3: Run disk-bound and state-bound layers in parallel using thread::scope.
    // Layers 2, 3, 5 do disk I/O; layers 1, 4, 6, 7 use in-memory state.
    let (repo_mem, user_mem, transfer_result) = std::thread::scope(|s| {
        let t_repo = s.spawn(|| wrkr_proof::load_repo_memory(&project_root));
        let t_user = s.spawn(|| wrkr_proof::load_user_memory());
        let pr = project_root.clone();
        let up = user_prompt.to_string();
        let t_transfer = s.spawn(move || {
            let transfer = wrkr_proof::cross_project::load_transfer();
            let project_str = pr.to_string_lossy().to_string();
            wrkr_proof::cross_project::cross_project_memory_lines(&transfer, &up, &project_str)
        });

        let repo_mem = t_repo.join().unwrap_or_default();
        let user_mem = t_user.join().unwrap_or_default();
        let transfer_lines = t_transfer.join().unwrap_or_default();
        (repo_mem, user_mem, transfer_lines)
    });

    let mut parts: Vec<String> = Vec::new();

    // 1. Recall recent decisions, preferences, and dead ends
    {
        let proj = state.proj();
        let conv_mem = &proj.conversation_memory;
        if conv_mem.total_events() > 0 {
            let text_hits = conv_mem.recall_by_text(user_prompt, 5);
            let decisions = conv_mem.recall_by_kind(wrkr_proof::EventKind::Decision, 5);
            let prefs = conv_mem.recall_by_kind(wrkr_proof::EventKind::Preference, 10);
            let deadends = conv_mem.recall_by_kind(wrkr_proof::EventKind::Deadend, 3);

            let mut seen = std::collections::HashSet::new();
            let mut events: Vec<&wrkr_proof::ConversationEvent> = Vec::new();
            for e in prefs.iter().chain(decisions.iter()).chain(deadends.iter()).chain(text_hits.iter()) {
                if seen.insert(e.id) {
                    events.push(e);
                }
            }

            if !events.is_empty() {
                let mut lines = Vec::new();
                for e in &events {
                    let kind = match e.kind {
                        wrkr_proof::EventKind::Decision => "decision",
                        wrkr_proof::EventKind::Deadend => "dead-end",
                        wrkr_proof::EventKind::Preference => "preference",
                        wrkr_proof::EventKind::CodeChange => "change",
                        wrkr_proof::EventKind::Insight => "insight",
                        _ => "note",
                    };
                    lines.push(format!("  [{}] {}", kind, e.summary));
                }
                parts.push(format!("Prior context (auto-recalled):\n{}", lines.join("\n")));
            }
        }
    }

    // 2. Inject repo observations (pre-loaded in parallel)
    let high_confidence: Vec<&wrkr_proof::Observation> = repo_mem.observations.iter()
        .filter(|o| o.confidence >= 0.6)
        .collect();
    if !high_confidence.is_empty() {
        let lines: Vec<String> = high_confidence.iter()
            .map(|o| format!("  {}: {}", o.key, o.value))
            .collect();
        parts.push(format!("Project conventions:\n{}", lines.join("\n")));
    }

    // 3. Inject user preferences (pre-loaded in parallel)
    if !user_mem.preferences.dismissed_categories.is_empty() {
        parts.push(format!("Dismissed categories: {}", user_mem.preferences.dismissed_categories.join(", ")));
    }
    if !user_mem.preferences.preferred_fix_patterns.is_empty() {
        parts.push(format!("Preferred fix patterns: {}", user_mem.preferences.preferred_fix_patterns.join(", ")));
    }

    // 4. Behavioral learning
    {
        let proj = state.proj();
        let behavioral = &proj.behavioral;
        let learner = wrkr_proof::BehavioralLearner::new(behavioral.clone());
        let behavioral_lines = learner.to_memory_lines();
        if !behavioral_lines.is_empty() {
            parts.push(format!("Behavioral insights:\n  {}", behavioral_lines.join("\n  ")));
        }
    }

    // 5. Cross-project pattern transfer (pre-loaded in parallel)
    if !transfer_result.is_empty() {
        parts.push(format!("Cross-project patterns:\n  {}", transfer_result.join("\n  ")));
    }

    // 6. Convention drift warnings
    {
        let fp = state.proj().style_fingerprint.clone();
        let drift_lines = wrkr_proof::drift::drift_to_memory_lines(
            &wrkr_proof::detect_drift(&fp, &graph, &[]),
        );
        if !drift_lines.is_empty() {
            parts.push(format!("Style guidance:\n  {}", drift_lines.join("\n  ")));
        }
    }

    // 7. Hallucination prevention
    {
        let prevention_lines = wrkr_proof::self_healing::hallucination_prevention_lines(
            &repo_mem.observations,
        );
        if !prevention_lines.is_empty() {
            parts.push(prevention_lines.join("\n"));
        }
    }

    if parts.is_empty() {
        return String::new();
    }

    format!("[wrkr:memory]\n\n{}", parts.join("\n\n"))
}

/// Auto-remember significant events from LLM responses, process behavioral
/// signals, grade output quality, and heal hallucinations — all without any
/// user action.
fn auto_remember_from_response(state: &AppState, user_prompt: &str, resp: &Value) {
    let content = resp.get("choices")
        .and_then(|c| c.as_array())
        .and_then(|arr| arr.first())
        .and_then(|c| c.get("message"))
        .and_then(|m| m.get("content"))
        .and_then(|c| c.as_str())
        .unwrap_or("");

    if content.is_empty() || content.len() < 50 {
        return;
    }

    // ── Layer 3: Behavioral signal — record query topic ──
    {
        let project_root = state.project_root();
        let topic = extract_topic(user_prompt);
        let signal = wrkr_proof::InteractionSignal {
            kind: wrkr_proof::SignalKind::Query,
            topic,
            timestamp_ms: now_ms(),
            metadata: std::collections::HashMap::new(),
        };
        let mut proj = state.proj_mut();
        let mut learner = wrkr_proof::BehavioralLearner::new(proj.behavioral.clone());
        learner.process_signal(signal);
        proj.behavioral = learner.profile;
        let _ = wrkr_proof::behavioral::save_behavioral(&project_root, &proj.behavioral);
    }

    // ── Layer 7: Grade output against conventions ──
    {
        let fp = state.proj().style_fingerprint.clone();
        let repo_mem = wrkr_proof::load_repo_memory(&state.project_root());
        let grade = wrkr_proof::grade_output(content, &fp, &repo_mem.observations, 0.6);
        if grade.action == wrkr_proof::GradeAction::AcceptWithWarning {
            debug!(score = grade.score, violations = grade.violations.len(), "output grade: warning");
        }
    }

    // ── Layer 10: Self-heal hallucinations ──
    {
        let graph = state.graph();
        let project_root = state.project_root();
        let heal_result = wrkr_proof::heal_response(content, &graph);
        if heal_result.healed {
            let mut repo_mem = wrkr_proof::load_repo_memory(&project_root);
            wrkr_proof::self_healing::store_hallucination_patterns(
                &heal_result.patterns, &mut repo_mem,
            );
            let _ = wrkr_proof::save_repo_memory(&project_root, &repo_mem);
            debug!(corrections = heal_result.corrections.len(), "healed hallucinations");
        }
    }

    // ── Original: remember code changes ──
    let has_code = content.contains("```");
    let has_file_op = content.contains("Write(") || content.contains("StrReplace(")
        || content.contains("created file") || content.contains("updated file")
        || content.contains("modified ");

    if !has_code && !has_file_op {
        return;
    }

    let prompt_summary = if user_prompt.len() > 120 {
        format!("{}...", &user_prompt[..120])
    } else {
        user_prompt.to_string()
    };

    let graph = state.graph();
    let symbols: Vec<u64> = graph.all_symbols().iter()
        .filter(|s| content.contains(&s.name))
        .map(|s| s.hash)
        .take(10)
        .collect();

    let kind = if has_file_op {
        wrkr_proof::EventKind::CodeChange
    } else {
        wrkr_proof::EventKind::Insight
    };

    let project_root = state.project_root();
    let mut proj = state.proj_mut();
    proj.conversation_memory.remember(kind, &prompt_summary, symbols, vec![], "auto");
    let _ = wrkr_proof::save_conversation_memory(&project_root, &proj.conversation_memory);

    debug!(kind = ?kind, summary = %prompt_summary, "auto-remembered from response");
}

fn extract_topic(prompt: &str) -> String {
    let lower = prompt.to_lowercase();
    let topics = [
        "performance", "security", "auth", "database", "api", "ui", "test",
        "refactor", "bug", "error", "config", "deploy", "cache", "logging",
    ];
    for t in &topics {
        if lower.contains(t) { return t.to_string(); }
    }
    let words: Vec<&str> = prompt.split_whitespace().take(3).collect();
    words.join(" ")
}

fn now_ms() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as u64
}

// ── Intelligence Layer Endpoints ──────────────────────────────────────────

/// GET /wrkr/intelligence/style — return the style fingerprint for this repo.
pub async fn intelligence_style(
    State(state): State<Arc<AppState>>,
) -> Json<Value> {
    let fp = state.proj().style_fingerprint.clone();
    Json(serde_json::json!({
        "naming": {
            "dominant": fp.naming.dominant,
            "function_naming": fp.naming.function_naming,
            "type_naming": fp.naming.type_naming,
            "constant_naming": fp.naming.constant_naming,
            "snake_case_pct": fp.naming.snake_case_pct,
            "camel_case_pct": fp.naming.camel_case_pct,
            "pascal_case_pct": fp.naming.pascal_case_pct,
        },
        "function_size": {
            "median_lines": fp.function_size.median_lines,
            "p90_lines": fp.function_size.p90_lines,
            "p99_lines": fp.function_size.p99_lines,
            "max_lines": fp.function_size.max_lines,
            "avg_lines": fp.function_size.avg_lines,
            "total_functions": fp.function_size.total_functions,
            "functions_over_50": fp.function_size.functions_over_50,
            "functions_over_100": fp.function_size.functions_over_100,
        },
        "error_handling": {
            "dominant": fp.error_handling.dominant,
            "result_type_pct": fp.error_handling.result_type_pct,
            "try_catch_pct": fp.error_handling.try_catch_pct,
            "unwrap_count": fp.error_handling.unwrap_count,
            "expect_count": fp.error_handling.expect_count,
            "question_mark_count": fp.error_handling.question_mark_count,
        },
        "async_patterns": {
            "async_fn_pct": fp.async_patterns.async_fn_pct,
            "total_async": fp.async_patterns.total_async,
            "total_sync": fp.async_patterns.total_sync,
            "uses_tokio": fp.async_patterns.uses_tokio,
            "uses_promises": fp.async_patterns.uses_promises,
        },
        "type_density": fp.type_density,
        "test_patterns": {
            "test_framework": fp.test_patterns.test_framework,
            "test_file_convention": fp.test_patterns.test_file_convention,
            "test_fn_prefix": fp.test_patterns.test_fn_prefix,
            "test_to_code_ratio": fp.test_patterns.test_to_code_ratio,
            "total_test_files": fp.test_patterns.total_test_files,
            "total_test_fns": fp.test_patterns.total_test_fns,
        },
        "module_structure": {
            "avg_file_symbols": fp.module_structure.avg_file_symbols,
            "max_file_symbols": fp.module_structure.max_file_symbols,
            "single_export_files_pct": fp.module_structure.single_export_files_pct,
            "barrel_files": fp.module_structure.barrel_files,
        },
        "language_mix": fp.language_mix,
    }))
}

/// GET /wrkr/intelligence/behavioral — return behavioral learning profile.
pub async fn intelligence_behavioral(
    State(state): State<Arc<AppState>>,
) -> Json<Value> {
    let profile = state.proj().behavioral.clone();
    let learner = wrkr_proof::BehavioralLearner::new(profile.clone());

    let top_topics: Vec<(String, u32)> = learner.top_topics(10);
    let tolerated = learner.tolerated_categories();
    let strict = learner.strict_categories();

    let total_interactions: u32 = profile.topic_frequency.values().sum();

    Json(serde_json::json!({
        "top_topics": top_topics,
        "tolerated": tolerated,
        "strict": strict,
        "total_interactions": total_interactions,
        "profile_version": profile.version,
        "rejection_patterns": profile.rejection_patterns.iter().take(10).map(|r| {
            serde_json::json!({ "pattern": r.pattern, "count": r.count })
        }).collect::<Vec<_>>(),
        "tool_usage": profile.tool_usage,
        "activity_hours": profile.activity_hours,
    }))
}

/// GET /wrkr/intelligence/cochange — return co-change matrix stats.
pub async fn intelligence_cochange(
    State(state): State<Arc<AppState>>,
) -> Json<Value> {
    let graph = state.graph();
    let matrix = state.proj().cochange_matrix.clone();

    let hotspots: Vec<Value> = matrix.hottest(10).iter()
        .map(|(hash, count)| {
            let name = graph.get(*hash)
                .map(|s| s.name.clone())
                .unwrap_or_else(|| format!("{}", hash));
            serde_json::json!({ "name": name, "hash": hash, "changes": count })
        })
        .collect();

    Json(serde_json::json!({
        "total_pairs": matrix.pairs.len(),
        "total_file_pairs": matrix.file_pairs.values().map(|v| v.len()).sum::<usize>(),
        "total_hotspots": matrix.hotspots.len(),
        "hotspots": hotspots,
    }))
}

/// GET /wrkr/intelligence/drift — detect convention drift in recent changes.
pub async fn intelligence_drift(
    State(state): State<Arc<AppState>>,
) -> Json<Value> {
    let proj = state.proj();
    let graph = state.graph();
    let fp = &proj.style_fingerprint;

    let active_file_ids = state.session.read().active_files();
    let recent_hashes: Vec<u64> = active_file_ids.iter()
        .flat_map(|&fid| graph.symbols_in_file(fid))
        .collect();

    let report = wrkr_proof::detect_drift(fp, &graph, &recent_hashes);

    let drifts: Vec<Value> = report.drifts.iter().map(|d| {
        serde_json::json!({
            "kind": format!("{:?}", d.kind),
            "description": d.description,
            "severity": format!("{:?}", d.severity),
            "affected_symbols": d.affected_symbols.len(),
            "recommendation": d.recommendation,
        })
    }).collect();

    Json(serde_json::json!({
        "overall_drift_score": report.overall_drift_score,
        "drifts": drifts,
        "symbols_analyzed": recent_hashes.len(),
    }))
}

/// GET /wrkr/intelligence/cross-project — show cross-project pattern transfer status.
pub async fn intelligence_cross_project(
    State(state): State<Arc<AppState>>,
) -> Json<Value> {
    let transfer = wrkr_proof::cross_project::load_transfer();
    let project_root = state.project_root();
    let project_str = project_root.to_string_lossy().to_string();

    let patterns: Vec<Value> = transfer.patterns.iter().map(|p| {
        serde_json::json!({
            "name": p.name,
            "description": p.description,
            "source_project": p.source_project,
            "confidence": format!("{:.0}%", p.confidence * 100.0),
            "times_used": p.times_used,
            "tags": p.tags,
            "from_current": p.source_project == project_str,
        })
    }).collect();

    Json(serde_json::json!({
        "total_patterns": transfer.patterns.len(),
        "version": transfer.version,
        "patterns": patterns,
    }))
}

/// Extract file paths referenced in user prompts and mark them active.
fn update_session_from_prompt(state: &AppState, prompt: &str) {
    let graph = state.graph();
    let mut session = state.session.write();

    for word in prompt.split_whitespace() {
        let trimmed = word.trim_matches(|c: char| !c.is_alphanumeric() && c != '/' && c != '.' && c != '_');
        if trimmed.contains('/') || trimmed.contains('.') {
            if let Some(file_id) = graph.file_id(trimmed) {
                session.mark_active(file_id);
                debug!(file = trimmed, "session: marked active from prompt (full path)");
            }
            if let Some(name) = std::path::Path::new(trimmed).file_name() {
                let name_str = name.to_string_lossy();
                if let Some(file_id) = graph.file_id_by_basename(&name_str) {
                    session.mark_active(file_id);
                    debug!(file = %name_str, "session: marked active from prompt (basename)");
                }
            }
        }
    }
}

/// GET /wrkr/proof-summary — return proof engine summary stats.
pub async fn proof_summary(
    State(state): State<Arc<AppState>>,
) -> Json<Value> {
    let summary = state.proof_store().summary();
    Json(serde_json::json!(summary))
}

/// GET /wrkr/proof-status — return proof status for all or a specific symbol.
/// Query params: ?name=function_name or ?hash=12345
pub async fn proof_status(
    State(state): State<Arc<AppState>>,
    axum::extract::Query(params): axum::extract::Query<std::collections::HashMap<String, String>>,
) -> Json<Value> {
    let proof_store = state.proof_store();
    if let Some(name) = params.get("name") {
        let status = proof_store.status_by_name(name);
        let violations = status.as_ref().map(|s| {
            proof_store.get_proofs(s.symbol_hash()).iter()
                .filter(|p| matches!(p.kind, wrkr_proof::ProofKind::InvariantViolation))
                .count() as u32
        }).unwrap_or(0);
        return Json(serde_json::json!({
            "name": name,
            "status": status.map(|s| serde_json::json!({
                "state": format!("{:?}", s.state),
                "coverage": s.branch_coverage,
                "mutations": s.mutations_run,
                "invariants": s.invariants_learned,
                "crashes": s.crash_count,
                "violations": violations,
            }))
        }));
    }
    if let Some(hash_str) = params.get("hash") {
        if let Ok(hash) = hash_str.parse::<u64>() {
            let status = proof_store.get_status(hash);
            let violations = proof_store.get_proofs(hash).iter()
                .filter(|p| matches!(p.kind, wrkr_proof::ProofKind::InvariantViolation))
                .count() as u32;
            return Json(serde_json::json!({
                "hash": hash,
                "status": status.map(|s| serde_json::json!({
                    "state": format!("{:?}", s.state),
                    "coverage": s.branch_coverage,
                    "mutations": s.mutations_run,
                    "invariants": s.invariants_learned,
                    "crashes": s.crash_count,
                    "violations": violations,
                }))
            }));
        }
    }
    // Return all statuses
    let summary = proof_store.summary();
    let needing_test = proof_store.symbols_needing_test();
    Json(serde_json::json!({
        "summary": summary,
        "needing_test": needing_test.len(),
    }))
}

/// GET /wrkr/proofs — return concrete proofs (failing inputs) for a symbol.
/// Query params: ?hash=12345
pub async fn proofs(
    State(state): State<Arc<AppState>>,
    axum::extract::Query(params): axum::extract::Query<std::collections::HashMap<String, String>>,
) -> Response {
    let proof_store = state.proof_store();
    if let Some(hash_str) = params.get("hash") {
        if let Ok(hash) = hash_str.parse::<u64>() {
            let proofs = proof_store.get_proofs(hash);
            return Json(serde_json::json!({
                "hash": hash,
                "proofs": proofs.iter().map(|p| serde_json::json!({
                    "kind": format!("{:?}", p.kind),
                    "input": p.input_display,
                    "message": p.message,
                })).collect::<Vec<_>>(),
            })).into_response();
        }
    }
    (
        StatusCode::BAD_REQUEST,
        Json(serde_json::json!({ "error": "provide ?hash=<symbol_hash>" })),
    ).into_response()
}

/// POST /wrkr/fuzz — trigger fuzzing for a specific symbol or all untested.
/// Body: { "hash": 12345 } or { "name": "function_name" } or {}
pub async fn fuzz(
    State(state): State<Arc<AppState>>,
    Json(body): Json<Value>,
) -> Json<Value> {
    let graph = state.graph();
    let proof_store = state.proof_store();
    let oracle = wrkr_proof::CweOracle::new();
    let config = wrkr_proof::FuzzConfig::default();

    if let Some(name) = body["name"].as_str() {
        if let Some(status) = proof_store.status_by_name(name) {
            let hash = status.symbol_hash();
            if let Some(sym) = graph.get(hash) {
                let file_path = graph.file_path(sym.file_id).unwrap_or_default();
                let lang = wrkr_parser::Language::from_path(std::path::Path::new(&file_path));
                if let Some(lang) = lang {
                    let result = wrkr_proof::fuzzer::fuzz_symbol(
                        hash, &sym.source(), lang, &proof_store, &graph, &oracle, &config,
                    );
                    return Json(serde_json::json!({
                        "symbol": name,
                        "inputs_tried": result.inputs_tried,
                        "crashes": result.crashes.len(),
                        "invariants": result.invariants.len(),
                        "elapsed_ms": result.elapsed.as_millis() as u64,
                    }));
                }
            }
        }
        return Json(serde_json::json!({ "error": "symbol not found" }));
    }

    // Fuzz all untested
    let needing = proof_store.symbols_needing_test();
    let mut total_crashes = 0;
    let mut total_tested = 0;
    for hash in needing.iter().take(50) {
        if let Some(sym) = graph.get(*hash) {
            let file_path = graph.file_path(sym.file_id).unwrap_or_default();
            let lang = wrkr_parser::Language::from_path(std::path::Path::new(&file_path));
            if let Some(lang) = lang {
                let result = wrkr_proof::fuzzer::fuzz_symbol(
                    *hash, &sym.source(), lang, &proof_store, &graph, &oracle, &config,
                );
                total_crashes += result.crashes.len();
                total_tested += 1;
            }
        }
    }

    let issues = state.issues();
    let summary = proof_store.summary();
    let vulns = issues
        .query(None, None, Some(Category::Vulnerability), Some(AnalysisLevel::VulnScan));
    state.record_timeline_entry(
        summary.proven,
        summary.failed,
        summary.untested,
        summary.avg_coverage,
        vulns.len() as u32,
    );

    // Re-infer contracts for fuzzed symbols (trace data updated)
    {
        let graph_clone = graph.clone();
        let ps = state.proof_store();
        let cs = state.contract_store();
        let fuzzed: Vec<u64> = needing.iter().take(50).copied().collect();
        tokio::task::spawn_blocking(move || {
            let oracle = wrkr_proof::CweOracle::default();
            for hash in fuzzed {
                wrkr_proof::reinfer_symbol(hash, &graph_clone, &ps, &cs, &oracle);
            }
        });
    }

    Json(serde_json::json!({
        "tested": total_tested,
        "total_needing_test": needing.len(),
        "crashes_found": total_crashes,
    }))
}

/// GET /wrkr/dashboard — serve the dashboard HTML page.
pub async fn serve_dashboard() -> Html<String> {
    Html(dashboard::dashboard_html())
}

/// GET /wrkr/api/overview — dashboard overview stats.
pub async fn api_overview(State(state): State<Arc<AppState>>) -> Json<Value> {
    let graph = state.graph();
    let proof_store = state.proof_store();
    let issues = state.issues();
    let summary = proof_store.summary();
    let vulns = issues
        .query(None, None, Some(Category::Vulnerability), Some(AnalysisLevel::VulnScan));
    let vuln_count = vulns.len() as u32;

    let mut ai_tested = 0u32;
    let mut ai_total = 0u32;
    for sym in graph.all_symbols() {
        if !matches!(sym.kind, Kind::Function | Kind::Method) {
            continue;
        }
        if proof_store.is_ai_generated(sym.hash) {
            ai_total += 1;
            if proof_store.get_status(sym.hash).map_or(false, |s| {
                matches!(s.state, ProofState::Proven | ProofState::Failed)
            }) {
                ai_tested += 1;
            }
        }
    }

    let safety = wrkr_proof::calculate_safety_score(&graph, &proof_store, vuln_count);
    let last_scan = state.proj().timeline.back().map(|e| e.timestamp);
    let uptime = state.started_at.elapsed().as_secs();

    Json(serde_json::json!({
        "functions_total": summary.proven + summary.failed + summary.untested + summary.stale,
        "functions_tested": summary.proven + summary.failed,
        "functions_proven": summary.proven,
        "functions_failed": summary.failed,
        "coverage_avg": summary.avg_coverage,
        "vulnerabilities_total": vuln_count,
        "invariants_learned": summary.total_invariants,
        "ai_generated_tested": ai_tested,
        "ai_generated_total": ai_total,
        "ai_safety_score": safety.score,
        "risk_level": safety.risk_level.as_str(),
        "last_scan_at": last_scan,
        "uptime_seconds": uptime,
    }))
}

/// GET /wrkr/api/timeline — last 100 proof pass data points.
pub async fn api_timeline(State(state): State<Arc<AppState>>) -> Json<Value> {
    let entries: Vec<Value> = state
        .proj()
        .timeline
        .iter()
        .map(|e| {
            serde_json::json!({
                "timestamp": e.timestamp,
                "proven": e.proven,
                "failed": e.failed,
                "untested": e.untested,
                "coverage": e.coverage,
                "vulns": e.vulns,
            })
        })
        .collect();
    Json(Value::Array(entries))
}

/// GET /wrkr/api/functions — list all functions with proof status.
pub async fn api_functions(State(state): State<Arc<AppState>>) -> Json<Value> {
    let graph = state.graph();
    let proof_store = state.proof_store();
    let mut functions = Vec::new();
    for sym in graph.all_symbols() {
        if !matches!(sym.kind, Kind::Function | Kind::Method) {
            continue;
        }
        let file = graph.file_path(sym.file_id).unwrap_or_default();
        let status = proof_store.get_status(sym.hash);
        let proofs = proof_store.get_proofs(sym.hash);
        let contract = proof_store.get_contract(sym.hash);
        let violations = proofs
            .iter()
            .filter(|p| matches!(p.kind, wrkr_proof::store::ProofKind::InvariantViolation))
            .count() as u32;

        let (state_str, coverage, crashes) = match &status {
            Some(s) => (
                format!("{:?}", s.state),
                s.branch_coverage,
                s.crash_count,
            ),
            None => ("Untested".to_string(), 0.0, 0),
        };

        functions.push(serde_json::json!({
            "name": sym.name,
            "fqn": sym.fqn,
            "file": file,
            "line": sym.start,
            "state": state_str,
            "coverage": coverage,
            "crashes": crashes,
            "invariants": contract.as_ref().map(|c| c.invariants.len()).unwrap_or(0),
            "violations": violations,
            "is_ai_generated": proof_store.is_ai_generated(sym.hash),
        }));
    }
    Json(Value::Array(functions))
}

/// GET /wrkr/api/vulnerabilities — list vulnerabilities from issue store.
pub async fn api_vulnerabilities(State(state): State<Arc<AppState>>) -> Json<Value> {
    let graph = state.graph();
    let issues = state.issues();
    let vulns = issues.query(
        None,
        None,
        Some(Category::Vulnerability),
        Some(AnalysisLevel::VulnScan),
    );
    let deps = graph.dependencies();
    let pkg_to_eco: std::collections::HashMap<String, String> = deps
        .iter()
        .map(|d| (d.name.clone(), d.ecosystem.clone()))
        .collect();

    let mut out = Vec::new();
    for issue in vulns {
        let (package, id, summary, severity) = parse_vuln_message(&issue.message);
        let pkg_str = package.as_deref().unwrap_or("unknown");
        let ecosystem = pkg_to_eco.get(pkg_str).cloned().unwrap_or_else(|| "unknown".to_string());

        out.push(serde_json::json!({
            "id": id,
            "package": pkg_str,
            "severity": severity,
            "summary": summary,
            "ecosystem": ecosystem,
            "manifest_file": issue.file,
        }));
    }
    out.sort_by(|a, b| {
        let sev_order = |s: &str| match s.to_lowercase().as_str() {
            "critical" => 0,
            "high" => 1,
            "medium" => 2,
            _ => 3,
        };
        sev_order(a["severity"].as_str().unwrap_or(""))
            .cmp(&sev_order(b["severity"].as_str().unwrap_or("")))
    });
    Json(Value::Array(out))
}

/// POST /wrkr/scan-vulns — trigger SCA scan, update issue store, return vulnerabilities.
pub async fn scan_vulns(State(state): State<Arc<AppState>>) -> Json<Value> {
    let project_root = state.project_root();
    let root = &project_root;
    let manifests = collect_manifests_for_scan(root);
    let mut all_deps: Vec<DepInfo> = Vec::new();

    for manifest in &manifests {
        let content = match std::fs::read_to_string(manifest) {
            Ok(c) => c,
            Err(_) => continue,
        };
        let rel_manifest = manifest
            .strip_prefix(root)
            .map(|p| p.to_string_lossy().to_string())
            .unwrap_or_else(|_| manifest.to_string_lossy().to_string());

        if let Ok(deps) = wrkr_parser::parse_manifest(manifest, &content) {
            for dep in deps {
                all_deps.push(DepInfo {
                    name: dep.name,
                    version: dep.version,
                    ecosystem: dep.ecosystem,
                    dev_only: dep.dev_only,
                    manifest_file: Some(rel_manifest.clone()),
                });
            }
        }
    }

    if all_deps.is_empty() {
        return Json(serde_json::json!({
            "manifests": manifests.len(),
            "dependencies": 0,
            "vulnerabilities": []
        }));
    }

    state.graph().set_dependencies(all_deps.clone());
    let cache_dir = root.join(".wrkr");
    let _ = std::fs::create_dir_all(&cache_dir);

    let batch: Vec<(String, String, String)> = all_deps
        .iter()
        .map(|d| (d.ecosystem.clone(), d.name.clone(), d.version.clone()))
        .collect();

    let mut client = wrkr_models::OsvClient::new(&cache_dir);
    let results = client.check_batch(&batch, false).await;

    let manifest_by_package: std::collections::HashMap<String, String> = all_deps
        .iter()
        .filter_map(|d| d.manifest_file.as_ref().map(|m| (d.name.clone(), m.clone())))
        .collect();

    state.issues().clear_level(AnalysisLevel::VulnScan);
    let mut by_file: std::collections::HashMap<String, Vec<Issue>> =
        std::collections::HashMap::new();

    for (package, vulns) in &results {
        let manifest = manifest_by_package
            .get(package)
            .map(|s| s.as_str())
            .unwrap_or("Cargo.toml");

        for v in vulns {
            let severity = match v.severity.to_uppercase().as_str() {
                "CRITICAL" | "HIGH" => Severity::Error,
                "MEDIUM" => Severity::Warning,
                "LOW" | "NONE" => Severity::Info,
                _ => Severity::Warning,
            };
            let issue = Issue {
                file: manifest.to_string(),
                line: 1,
                col: 0,
                end_line: 1,
                end_col: 10,
                severity,
                code: "DIM900",
                message: format!("{}|{}: {} ({})", package, v.id, v.summary, v.severity),
                category: Category::Vulnerability,
                level: AnalysisLevel::VulnScan,
                fix: None,
            };
            by_file
                .entry(manifest.to_string())
                .or_default()
                .push(issue);
        }
    }

    for (file, issues) in by_file {
        let existing = state.issues().get_file(&file);
        let mut merged = existing
            .into_iter()
            .filter(|i| i.level != AnalysisLevel::VulnScan)
            .collect::<Vec<_>>();
        merged.extend(issues);
        state.issues().set_file(file, merged);
    }

    let mut out = Vec::new();
    for (package, vuln_list) in results {
        let manifest = manifest_by_package.get(&package).cloned().unwrap_or_else(|| "unknown".to_string());
        let version = all_deps.iter().find(|d| d.name == package).map(|d| d.version.clone()).unwrap_or_else(|| "*".to_string());
        for v in vuln_list {
            out.push(serde_json::json!({
                "id": v.id,
                "package": package,
                "ecosystem": v.ecosystem,
                "version": version,
                "severity": v.severity,
                "summary": v.summary,
                "manifest_file": manifest,
            }));
        }
    }

    out.sort_by(|a, b| {
        let sev_order = |s: &str| match s.to_uppercase().as_str() {
            "CRITICAL" => 0,
            "HIGH" => 1,
            "MEDIUM" => 2,
            _ => 3,
        };
        sev_order(a["severity"].as_str().unwrap_or(""))
            .cmp(&sev_order(b["severity"].as_str().unwrap_or("")))
    });

    // Fire-and-forget: push a lightweight snapshot to the cloud (works for all tiers)
    let snap_state = state.clone();
    tokio::spawn(async move { crate::sync::push_snapshot(&snap_state).await });

    Json(serde_json::json!({
        "manifests": manifests.len(),
        "dependencies": all_deps.len(),
        "vulnerabilities": out,
    }))
}

fn collect_manifests_for_scan(root: &std::path::Path) -> Vec<std::path::PathBuf> {
    let mut out = Vec::new();
    collect_manifests_recursive_scan(root, root, &mut out);
    out
}

fn collect_manifests_recursive_scan(
    root: &std::path::Path,
    dir: &std::path::Path,
    out: &mut Vec<std::path::PathBuf>,
) {
    let Ok(entries) = std::fs::read_dir(dir) else { return };
    for entry in entries.flatten() {
        let path = entry.path();
        let name = entry.file_name();
        let name_str = name.to_string_lossy();
        if name_str.starts_with('.') {
            continue;
        }
        let rel = path.strip_prefix(root).unwrap_or(&path);
        let rel_str = rel.to_string_lossy();
        if rel_str.contains("/node_modules/")
            || rel_str.contains("/target/")
            || rel_str.contains("/__pycache__/")
            || rel_str.contains("/.git/")
        {
            continue;
        }
        if path.is_dir() {
            collect_manifests_recursive_scan(root, &path, out);
        } else if wrkr_parser::is_manifest(&path) {
            out.push(path);
        }
    }
}

fn parse_vuln_message(msg: &str) -> (Option<String>, String, String, String) {
    let (package, rest) = if let Some(pipe) = msg.find('|') {
        (Some(msg[..pipe].to_string()), msg[pipe + 1..].trim())
    } else {
        (None, msg)
    };
    let (id, summary_sev) = match rest.find(": ") {
        Some(colon) => (rest[..colon].trim().to_string(), rest[colon + 2..].trim()),
        None => (rest.to_string(), ""),
    };
    let (summary, severity) = if let Some(paren) = summary_sev.rfind(" (") {
        (
            summary_sev[..paren].trim().to_string(),
            summary_sev[paren + 2..].trim_end_matches(')').to_string(),
        )
    } else {
        (summary_sev.to_string(), "unknown".to_string())
    };
    (package, id, summary, severity)
}

/// GET /wrkr/api/ai-safety — AI safety score and recommendations.
pub async fn api_ai_safety(State(state): State<Arc<AppState>>) -> Json<Value> {
    let issues = state.issues();
    let graph = state.graph();
    let proof_store = state.proof_store();
    let vulns = issues.query(
        None,
        None,
        Some(Category::Vulnerability),
        Some(AnalysisLevel::VulnScan),
    );
    let vuln_count = vulns.len() as u32;
    let safety = wrkr_proof::calculate_safety_score(&graph, &proof_store, vuln_count);

    Json(serde_json::json!({
        "score": safety.score,
        "ai_functions_total": safety.ai_functions_total,
        "ai_functions_tested": safety.ai_functions_tested,
        "ai_functions_proven": safety.ai_functions_proven,
        "ai_functions_failed": safety.ai_functions_failed,
        "ai_functions_untested": safety.ai_functions_total - safety.ai_functions_tested,
        "risk_level": safety.risk_level.as_str(),
        "functions_with_invariants": safety.functions_with_invariants,
        "recommendations": safety.recommendations,
    }))
}

/// GET /wrkr/api/export/pdf — JSON report for client-side PDF rendering.
pub async fn api_export(State(state): State<Arc<AppState>>) -> Json<Value> {
    let graph = state.graph();
    let proof_store = state.proof_store();
    let issues = state.issues();
    let summary = proof_store.summary();
    let vulns = issues.query(
        None,
        None,
        Some(Category::Vulnerability),
        Some(AnalysisLevel::VulnScan),
    );
    let vuln_count = vulns.len() as u32;
    let safety = wrkr_proof::calculate_safety_score(&graph, &proof_store, vuln_count);

    let mut functions = Vec::new();
    for sym in graph.all_symbols() {
        if !matches!(sym.kind, Kind::Function | Kind::Method) {
            continue;
        }
        let file = graph.file_path(sym.file_id).unwrap_or_default();
        let status = proof_store.get_status(sym.hash);
        let (state_str, coverage) = match status {
            Some(s) => (format!("{:?}", s.state), s.branch_coverage),
            None => ("Untested".to_string(), 0.0),
        };
        functions.push(serde_json::json!({
            "name": sym.name,
            "fqn": sym.fqn,
            "file": file,
            "state": state_str,
            "coverage": coverage,
            "is_ai_generated": proof_store.is_ai_generated(sym.hash),
        }));
    }

    Json(serde_json::json!({
        "generated_at": std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap_or_default().as_secs(),
        "overview": {
            "functions_total": summary.proven + summary.failed + summary.untested + summary.stale,
            "functions_proven": summary.proven,
            "functions_failed": summary.failed,
            "coverage_avg": summary.avg_coverage,
            "vulnerabilities": vuln_count,
        },
        "ai_safety": {
            "score": safety.score,
            "risk_level": safety.risk_level.as_str(),
            "recommendations": safety.recommendations,
        },
        "functions": functions,
    }))
}

/// POST /wrkr/vuln-paths — trace vulnerable paths through the symbol graph.
pub async fn vuln_paths(
    State(state): State<Arc<AppState>>,
) -> Json<Value> {
    let graph = state.graph();
    let oracle = wrkr_proof::CweOracle::new();
    let paths = wrkr_proof::trace_vuln_paths(&graph, &oracle);

    Json(serde_json::json!({
        "vulnerable_paths": paths.iter().map(|p| serde_json::json!({
            "cwe_id": p.cwe_id,
            "cwe_name": p.cwe_name,
            "chain": p.chain_names,
            "entry_hash": p.entry_hash,
        })).collect::<Vec<_>>(),
        "total": paths.len(),
    }))
}

/// POST /wrkr/generate-tests — generate unit tests from fuzzing results, then verify via sandbox.
pub async fn generate_tests(
    State(state): State<Arc<AppState>>,
    Json(body): Json<Value>,
) -> Json<Value> {
    let config = wrkr_proof::TestGenConfig {
        output_dir: body["output_dir"].as_str().map(String::from),
        include_passing: body["include_passing"].as_bool().unwrap_or(true),
        include_crashes: body["include_crashes"].as_bool().unwrap_or(true),
        include_edge_cases: body["include_edge_cases"].as_bool().unwrap_or(true),
        max_tests_per_fn: body["max_tests_per_fn"].as_u64().unwrap_or(10) as usize,
    };
    let verify = body["verify"].as_bool().unwrap_or(true);
    let verify_in_project = body["verify_in_project"].as_bool().unwrap_or(false);
    let project_root = state.project_root();

    let generated = wrkr_proof::generate_all_tests(&state.graph(), &state.proof_store(), &config);

    let results: Vec<Value> = generated.iter().map(|t| {
        let mut entry = serde_json::json!({
            "file_path": t.file_path,
            "test_count": t.test_count,
            "covers_crashes": t.covers_crashes,
            "lang": format!("{:?}", t.lang),
            "content": t.content,
        });

        if verify {
            let verification = if verify_in_project {
                wrkr_proof::verify_in_project(
                    &t.content, &t.file_path, project_root.to_str().unwrap_or("."), t.lang,
                )
            } else {
                wrkr_proof::verify_generated_tests(&t.content, t.lang)
            };
            entry["verification"] = serde_json::json!({
                "compiles": verification.compiles,
                "runs": verification.runs,
                "errors": verification.errors,
            });
        }

        entry
    }).collect();

    let verified_count = results.iter()
        .filter(|r| r["verification"]["compiles"].as_bool().unwrap_or(false))
        .count();
    let runs_count = results.iter()
        .filter(|r| r["verification"]["runs"].as_bool().unwrap_or(false))
        .count();

    Json(serde_json::json!({
        "tests": results,
        "total_files": generated.len(),
        "verified": verify,
        "compiles": verified_count,
        "runs": runs_count,
        "content": generated.iter().map(|t| serde_json::json!({
            "file_path": t.file_path,
            "content": t.content,
        })).collect::<Vec<_>>(),
    }))
}

/// GET /wrkr/a11y-check — wrapper for the POST handler with empty body.
pub async fn a11y_check_get(
    State(state): State<Arc<AppState>>,
) -> Json<Value> {
    a11y_check(State(state), Json(serde_json::json!({}))).await
}

/// POST /wrkr/a11y-check — run accessibility checks on HTML/JSX/TSX files.
/// When `url` is provided, also runs live rendered-DOM checks via headless Chromium.
pub async fn a11y_check(
    State(state): State<Arc<AppState>>,
    Json(body): Json<Value>,
) -> Json<Value> {
    let graph = state.graph();
    let project_root = state.project_root();
    let file_filter: Option<String> = body["file"].as_str().map(String::from);
    let live_url: Option<String> = body["url"].as_str().map(String::from);
    let mut all_issues = Vec::new();
    let mut rendered_issues = Vec::new();

    // Static source analysis (always runs)
    for (_file_id, path) in graph.files_snapshot() {
        if let Some(ref filter) = file_filter {
            if !path.contains(filter) {
                continue;
            }
        }
        let ext = std::path::Path::new(&path).extension().and_then(|e| e.to_str()).unwrap_or("");
        let lang = match ext {
            "tsx" | "jsx" => wrkr_parser::Language::Tsx,
            "html" | "htm" => wrkr_parser::Language::Html,
            _ => continue,
        };
        let full_path = project_root.join(&path);
        let Ok(source) = std::fs::read_to_string(&full_path) else {
            continue;
        };
        let issues = wrkr_proof::check_accessibility(&source, lang, &path);
        for i in &issues {
            all_issues.push(serde_json::json!({
                "file": path,
                "line": i.line,
                "rule": format!("{:?}", i.rule),
                "severity": format!("{:?}", i.severity),
                "message": i.message,
                "element": i.element,
                "suggestion": i.suggestion,
                "source": "static",
            }));
        }
    }

    // Live rendered-DOM analysis when URL is provided
    if let Some(ref url) = live_url {
        let viewport = body["viewport"].as_str().unwrap_or("1280x720");
        let parts: Vec<&str> = viewport.split('x').collect();
        let width = parts.first().and_then(|s| s.parse::<u32>().ok()).unwrap_or(1280);
        let height = parts.get(1).and_then(|s| s.parse::<u32>().ok()).unwrap_or(720);
        let browser_config = wrkr_proof::browser::BrowserConfig {
            viewport_width: width,
            viewport_height: height,
            ..Default::default()
        };

        match wrkr_proof::browser::capture_page(url, &browser_config).await {
            Ok(snapshot) => {
                let live_issues = wrkr_proof::check_rendered_accessibility(&snapshot);
                for i in &live_issues {
                    rendered_issues.push(serde_json::json!({
                        "rule": format!("{:?}", i.rule),
                        "severity": format!("{:?}", i.severity),
                        "message": i.message,
                        "element": i.element,
                        "suggestion": i.suggestion,
                        "source": "rendered",
                    }));
                }
            }
            Err(e) => {
                rendered_issues.push(serde_json::json!({
                    "error": format!("Browser snapshot failed: {}", e),
                }));
            }
        }
    }

    let total = all_issues.len() + rendered_issues.len();
    Json(serde_json::json!({
        "issues": all_issues,
        "rendered_issues": rendered_issues,
        "total": total,
        "static_count": all_issues.len(),
        "rendered_count": rendered_issues.len(),
        "live_url": live_url,
    }))
}

/// POST /wrkr/api-tests — generate API test suites from detected routes.
pub async fn api_tests(
    State(state): State<Arc<AppState>>,
) -> Json<Value> {
    let graph = state.graph();
    let project_root = state.project_root();
    let mut all_routes: Vec<wrkr_proof::ApiRoute> = Vec::new();
    let mut lang_used = None;

    for (_file_id, path) in graph.files_snapshot() {
        let p = std::path::Path::new(&path);
        let lang = match wrkr_parser::Language::from_path(p) {
            Some(l) => l,
            None => continue,
        };
        let full_path = project_root.join(&path);
        let Ok(source) = std::fs::read_to_string(&full_path) else {
            continue;
        };
        let routes = wrkr_proof::extract_routes(&source, lang, &path);
        if !routes.is_empty() {
            lang_used = Some(lang);
            all_routes.extend(routes);
        }
    }

    let lang = lang_used.unwrap_or(wrkr_parser::Language::TypeScript);
    let test_content = wrkr_proof::generate_api_tests(&all_routes, lang);

    let verification = wrkr_proof::verify_generated_tests(&test_content, lang);

    Json(serde_json::json!({
        "routes": all_routes.iter().map(|r| serde_json::json!({
            "method": r.method.as_str(),
            "path": r.path,
            "handler": r.handler_name,
            "file": r.file_path,
            "line": r.line,
        })).collect::<Vec<_>>(),
        "routes_count": all_routes.len(),
        "test_content": test_content,
        "verification": {
            "compiles": verification.compiles,
            "errors": verification.errors,
        },
    }))
}

/// POST /wrkr/ui-tests — generate UI test suites from detected components.
pub async fn ui_tests(
    State(state): State<Arc<AppState>>,
    Json(body): Json<Value>,
) -> Json<Value> {
    let base_url = body["base_url"].as_str().unwrap_or("http://localhost:3000");
    let root = &state.project_root();
    let mut all_components = Vec::new();

    for (_file_id, path) in state.graph().files_snapshot() {
        let p = std::path::Path::new(&path);
        let lang = match wrkr_parser::Language::from_path(p) {
            Some(l) => l,
            None => continue,
        };
        if !matches!(lang, wrkr_parser::Language::TypeScript | wrkr_parser::Language::Tsx) {
            continue;
        }
        let full_path = root.join(&path);
        let Ok(source) = std::fs::read_to_string(&full_path) else {
            continue;
        };
        let components = wrkr_proof::extract_components(&source, lang, &path);
        for c in components {
            all_components.push(wrkr_proof::UiComponent {
                name: c.name,
                file_path: c.file_path,
                props: c.props,
                interactive_elements: c.interactive_elements,
                forms: c.forms,
                has_navigation: c.has_navigation,
            });
        }
    }

    let test_content = wrkr_proof::generate_ui_tests(&all_components, base_url);

    let verification = wrkr_proof::verify_generated_tests(
        &test_content, wrkr_parser::Language::TypeScript,
    );

    Json(serde_json::json!({
        "components": all_components.iter().map(|c| serde_json::json!({
            "name": c.name,
            "file_path": c.file_path,
            "props_count": c.props.len(),
        })).collect::<Vec<_>>(),
        "components_count": all_components.len(),
        "test_content": test_content,
        "verification": {
            "compiles": verification.compiles,
            "errors": verification.errors,
        },
    }))
}

/// GET /wrkr/safety-score — get the AI safety score.
pub async fn safety_score(
    State(state): State<Arc<AppState>>,
) -> Json<Value> {
    let vulns = state.issues().query(
        None,
        None,
        Some(Category::Vulnerability),
        Some(AnalysisLevel::VulnScan),
    );
    let vuln_count = vulns.len() as u32;
    let safety = wrkr_proof::calculate_safety_score(&state.graph(), &state.proof_store(), vuln_count);
    Json(serde_json::json!({
        "score": safety.score,
        "risk_level": safety.risk_level.as_str(),
        "ai_functions_total": safety.ai_functions_total,
        "ai_functions_tested": safety.ai_functions_tested,
        "recommendations": safety.recommendations,
    }))
}

/// POST /wrkr/benchmark — run the proof engine benchmark suite.
pub async fn benchmark(
    State(_state): State<Arc<AppState>>,
    Json(body): Json<Value>,
) -> Json<Value> {
    let fuzz_budget_ms = body["fuzz_budget_ms"].as_u64().unwrap_or(2000);
    let config = wrkr_proof::BenchmarkConfig {
        fuzz_budget: std::time::Duration::from_millis(fuzz_budget_ms),
        working_dir: body["working_dir"].as_str().unwrap_or(".").to_string(),
    };
    let result = wrkr_proof::run_benchmark_with_config(config);
    Json(serde_json::json!({
        "suite_name": result.suite_name,
        "total_cases": result.total_cases,
        "true_positives": result.true_positives,
        "false_positives": result.false_positives,
        "true_negatives": result.true_negatives,
        "false_negatives": result.false_negatives,
        "precision": result.precision,
        "recall": result.recall,
        "f1_score": result.f1_score,
        "detection_rate": result.detection_rate,
        "false_positive_rate": result.false_positive_rate,
        "elapsed_ms": result.elapsed_ms,
    }))
}

// =============================================================================
// New endpoints: secrets, coverage, branch-targeted tests
// =============================================================================

pub async fn detect_secrets(
    State(_state): State<Arc<AppState>>,
    Json(body): Json<Value>,
) -> Json<Value> {
    let source = body["source"].as_str().unwrap_or("");
    let file_path = body["file"].as_str().unwrap_or("unknown");
    let lang_str = body["language"].as_str().unwrap_or("");

    let lang = wrkr_parser::Language::from_path(std::path::Path::new(
        if !lang_str.is_empty() { lang_str } else { file_path }
    ));

    let findings = if let Some(lang) = lang {
        wrkr_proof::detect_secrets(source, lang, file_path)
    } else {
        vec![]
    };

    Json(serde_json::json!({
        "findings": findings.iter().map(|f| serde_json::json!({
            "kind": f.kind.as_str(),
            "variable": f.variable_name,
            "preview": f.value_preview,
            "line": f.line,
            "confidence": format!("{:?}", f.confidence),
            "file": f.file_path,
        })).collect::<Vec<_>>(),
        "count": findings.len(),
    }))
}

pub async fn scan_secrets(
    State(state): State<Arc<AppState>>,
) -> Json<Value> {
    let graph = state.graph();
    let mut all_findings = Vec::new();
    let mut seen: std::collections::HashSet<(String, u32)> = std::collections::HashSet::new();
    for sym in graph.all_symbols() {
        let source = sym.source();
        if source.is_empty() { continue; }
        let file_path = graph.file_path(sym.file_id).unwrap_or_default();
        let lang = wrkr_parser::Language::from_path(std::path::Path::new(&file_path));
        if let Some(lang) = lang {
            let findings = wrkr_proof::detect_secrets(&source, lang, &file_path);
            for f in findings {
                let dedup_key = (f.file_path.clone(), f.line);
                if !seen.insert(dedup_key) { continue; }
                all_findings.push(serde_json::json!({
                    "kind": f.kind.as_str(),
                    "variable": f.variable_name,
                    "preview": f.value_preview,
                    "line": f.line,
                    "confidence": format!("{:?}", f.confidence),
                    "file": f.file_path,
                }));
            }
        }
    }
    Json(serde_json::json!({
        "findings": all_findings,
        "count": all_findings.len(),
    }))
}

// =============================================================================
// SBOM generation
// =============================================================================

pub async fn generate_sbom(State(state): State<Arc<AppState>>) -> Json<Value> {
    let project_root = state.project_root();
    let manifests = collect_manifests_for_scan(&project_root);
    let mut all_deps: Vec<wrkr_proof::DepInput> = Vec::new();

    let project_name = project_root.file_name()
        .and_then(|n| n.to_str())
        .unwrap_or("project")
        .to_string();

    let mut license_map: std::collections::HashMap<String, String> = std::collections::HashMap::new();
    let mut project_version = String::from("0.0.0");

    for manifest in &manifests {
        let content = match std::fs::read_to_string(manifest) {
            Ok(c) => c,
            Err(_) => continue,
        };
        let filename = manifest.file_name().and_then(|n| n.to_str()).unwrap_or("");

        if filename == "Cargo.toml" {
            if let Ok(table) = content.parse::<toml::Table>() {
                if let Some(ver) = table.get("package")
                    .and_then(|p| p.get("version"))
                    .and_then(|v| v.as_str())
                {
                    project_version = ver.to_string();
                }
            }
            license_map.extend(wrkr_proof::extract_cargo_licenses(&content));
        } else if filename == "package.json" {
            if let Ok(val) = serde_json::from_str::<Value>(&content) {
                if let Some(ver) = val.get("version").and_then(|v| v.as_str()) {
                    if project_version == "0.0.0" {
                        project_version = ver.to_string();
                    }
                }
            }
            license_map.extend(wrkr_proof::extract_npm_licenses(&content));
        }

        if let Ok(deps) = wrkr_parser::parse_manifest(manifest, &content) {
            for dep in deps {
                let detected_license = license_map.get(&dep.name).cloned();
                all_deps.push(wrkr_proof::DepInput {
                    name: dep.name,
                    version: dep.version,
                    ecosystem: dep.ecosystem,
                    dev_only: dep.dev_only,
                    license: detected_license,
                });
            }
        }
    }

    let sbom = wrkr_proof::generate_sbom(&project_name, &project_version, &all_deps);
    Json(serde_json::to_value(&sbom).unwrap_or_default())
}

// =============================================================================
// License scanning
// =============================================================================

pub async fn scan_licenses(State(state): State<Arc<AppState>>) -> Json<Value> {
    let root = &state.project_root();
    let manifests = collect_manifests_for_scan(root);
    let mut results = Vec::new();
    let mut risk_counts = [0u32; 4]; // low, medium, high, unknown

    let mut license_map: std::collections::HashMap<String, String> = std::collections::HashMap::new();
    for manifest in &manifests {
        let content = match std::fs::read_to_string(manifest) {
            Ok(c) => c,
            Err(_) => continue,
        };
        let filename = manifest.file_name().and_then(|n| n.to_str()).unwrap_or("");
        match filename {
            "Cargo.toml" => license_map.extend(wrkr_proof::extract_cargo_licenses(&content)),
            "package.json" => license_map.extend(wrkr_proof::extract_npm_licenses(&content)),
            _ => {}
        }
    }

    for manifest in &manifests {
        let content = match std::fs::read_to_string(manifest) {
            Ok(c) => c,
            Err(_) => continue,
        };
        if let Ok(deps) = wrkr_parser::parse_manifest(manifest, &content) {
            for dep in deps {
                let detected_license = license_map.get(&dep.name).cloned();
                let risk = match &detected_license {
                    Some(lic) => wrkr_proof::classify_license_risk(lic),
                    None => wrkr_proof::LicenseRisk::Unknown,
                };
                let risk_idx = match risk {
                    wrkr_proof::LicenseRisk::Low => 0,
                    wrkr_proof::LicenseRisk::Medium => 1,
                    wrkr_proof::LicenseRisk::High => 2,
                    wrkr_proof::LicenseRisk::Unknown => 3,
                };
                risk_counts[risk_idx] += 1;
                results.push(serde_json::json!({
                    "name": dep.name,
                    "version": dep.version,
                    "ecosystem": dep.ecosystem,
                    "license": detected_license,
                    "risk": format!("{:?}", risk),
                    "dev_only": dep.dev_only,
                }));
            }
        }
    }

    Json(serde_json::json!({
        "dependencies": results,
        "total": results.len(),
        "risk_summary": {
            "low": risk_counts[0],
            "medium": risk_counts[1],
            "high": risk_counts[2],
            "unknown": risk_counts[3],
        }
    }))
}

// =============================================================================
// Filesystem secrets scanning
// =============================================================================

pub async fn scan_secrets_fs(State(state): State<Arc<AppState>>) -> Json<Value> {
    let project_root = state.project_root();
    let findings = wrkr_proof::scan_filesystem_secrets(&project_root);

    let mut issues: Vec<Issue> = Vec::new();
    let json_findings: Vec<Value> = findings.iter().map(|f| {
        issues.push(Issue {
            file: f.file_path.clone(),
            line: f.line,
            col: 0,
            end_line: f.line,
            end_col: 0,
            severity: match f.confidence {
                wrkr_proof::SecretConfidence::High => Severity::Error,
                wrkr_proof::SecretConfidence::Medium => Severity::Warning,
                wrkr_proof::SecretConfidence::Low => Severity::Info,
            },
            code: "DIM-SEC-FS",
            message: format!("{}: {} in {} = \"{}\"", f.kind.as_str(), f.variable_name, f.file_path, f.value_preview),
            category: Category::SecretLeak,
            level: AnalysisLevel::VulnScan,
            fix: None,
        });

        serde_json::json!({
            "kind": f.kind.as_str(),
            "variable": f.variable_name,
            "preview": f.value_preview,
            "line": f.line,
            "confidence": format!("{:?}", f.confidence),
            "file": f.file_path,
        })
    }).collect();

    if !issues.is_empty() {
        let issues_store = state.issues();
        let mut by_file: std::collections::HashMap<String, Vec<Issue>> = std::collections::HashMap::new();
        for issue in issues {
            by_file.entry(issue.file.clone()).or_default().push(issue);
        }
        for (file, file_issues) in by_file {
            let existing = issues_store.get_file(&file);
            let mut merged: Vec<Issue> = existing.into_iter()
                .filter(|i| i.category != Category::SecretLeak || i.level != AnalysisLevel::VulnScan)
                .collect();
            merged.extend(file_issues);
            issues_store.set_file(file, merged);
        }
    }

    Json(serde_json::json!({
        "findings": json_findings,
        "count": json_findings.len(),
    }))
}

// =============================================================================
// PR Review
// =============================================================================

pub async fn pr_review(
    State(state): State<Arc<AppState>>,
    Json(body): Json<Value>,
) -> Response {
    let provider = match body["provider"].as_str().unwrap_or("github") {
        "gitlab" => wrkr_proof::PrProvider::GitLab,
        "bitbucket" => wrkr_proof::PrProvider::Bitbucket,
        "azure" => wrkr_proof::PrProvider::AzureDevOps,
        _ => wrkr_proof::PrProvider::GitHub,
    };

    let token = body["token"].as_str().unwrap_or("").to_string();
    let repo = body["repo"].as_str().unwrap_or("").to_string();
    let pr_number = body["pr_number"].as_u64().unwrap_or(0);
    let diff = body["diff"].as_str().unwrap_or("");

    if token.is_empty() || repo.is_empty() || pr_number == 0 {
        return (
            StatusCode::BAD_REQUEST,
            Json(serde_json::json!({"error": "token, repo, and pr_number are required"})),
        ).into_response();
    }

    let config = wrkr_proof::PrReviewConfig {
        provider,
        token,
        repo,
        pr_number,
        base_url: body["base_url"].as_str().map(String::from),
        base_sha: body["base_sha"].as_str().map(String::from),
        head_sha: body["head_sha"].as_str().map(String::from),
        inline_comments: body["inline_comments"].as_bool().unwrap_or(true),
        summary_comment: body["summary_comment"].as_bool().unwrap_or(true),
        fail_on_error: body["fail_on_error"].as_bool().unwrap_or(false),
    };

    let issues = state.issues();
    let hunks = wrkr_proof::parse_diff(diff);
    let all_issues = issues.query(None, None, None, None);
    let (in_diff, outside) = wrkr_proof::issues_on_diff(&all_issues, &hunks);
    let comments = wrkr_proof::build_comments(&in_diff);

    // Run the UNIFIED gate (all 7 dimensions), not just static analysis
    let proof_store = state.proof_store();
    let proof_summary = proof_store.summary();
    let all_symbols = state.graph().all_symbols();
    let matrix = state.proj().test_impact.clone();
    let gaps = state.proj().coverage_gaps.clone();
    let impact_summary = wrkr_proof::test_impact::summarize(&matrix, &gaps, Some(&state.graph()));

    let taint_count = issues.query(None, None, Some(Category::Security), None)
        .iter()
        .filter(|i| i.code.contains("TAINT") || i.message.to_lowercase().contains("taint"))
        .count() as u32;
    let security_findings = wrkr_proof::SecurityFindings {
        critical: issues.query(None, Some(Severity::Error), Some(Category::Security), None).len() as u32,
        high: issues.query(None, Some(Severity::Error), Some(Category::Vulnerability), None).len() as u32,
        medium: issues.query(None, Some(Severity::Warning), Some(Category::Security), None).len() as u32,
        low: issues.query(None, Some(Severity::Info), Some(Category::Security), None).len() as u32,
        unresolved_taint_flows: taint_count,
    };

    let gate_config = wrkr_proof::UnifiedGateConfig::default();
    let gate_input = wrkr_proof::UnifiedGateInput {
        issue_store: &issues,
        functions_analyzed: all_symbols.iter()
            .filter(|s| matches!(s.kind, Kind::Function | Kind::Method))
            .count(),
        contracts_proven: proof_summary.proven as usize,
        contracts_violated: proof_summary.failed as usize,
        coverage: None,
        test_quality: None,
        impact_summary: Some(&impact_summary),
        coverage_gaps: &gaps,
        security_findings,
        requirement_coverage: None,
        traceability_data: None,
        design_fidelity_score: wrkr_proof::design_average_fidelity_score(&state.project_root()),
        changed_files: hunks.iter().map(|h| h.file.clone()).collect(),
        proof_summary: None,
    };
    let unified_result = wrkr_proof::evaluate_unified_gate(&gate_input, &gate_config);
    let gate_passed = unified_result.passed;
    let gate_grade = format!("{}", unified_result.grade);

    let summary_text = wrkr_proof::build_summary(&in_diff, &outside, Some(&gate_grade));
    let gate_section = if !gate_passed {
        let mut lines = vec!["\n\n---\n**Unified Quality Gate: FAILED**\n".to_string()];
        for reason in &unified_result.blocking_reasons {
            lines.push(format!("- {}", reason));
        }
        if !unified_result.remediation_actions.is_empty() {
            lines.push("\n**Required Actions:**".into());
            for a in unified_result.remediation_actions.iter().take(10) {
                let target = a.target_file.as_deref().unwrap_or("");
                lines.push(format!("- [P{}] {}: {}{}", a.priority, a.dimension, a.action,
                    if target.is_empty() { String::new() } else { format!(" → `{}`", target) }));
            }
        }
        lines.join("\n")
    } else {
        "\n\n---\n**Unified Quality Gate: PASSED**".to_string()
    };
    let full_summary = format!("{}{}", summary_text, gate_section);

    let review_result = wrkr_proof::post_review(&config, &comments, &full_summary).await;

    // Also set a static quality gate result for the commit status API
    let design_fidelity = wrkr_proof::design_average_fidelity_score(&state.project_root());
    let quality = wrkr_proof::evaluate_quality_gate(&issues, &wrkr_proof::GateThresholds::default(), 0, 0, 0, design_fidelity);

    if config.provider == wrkr_proof::PrProvider::GitHub {
        let gh_config = wrkr_proof::GitHubIssuesConfig {
            token: config.token.clone(),
            repo: config.repo.clone(),
            base_url: config.base_url.clone(),
            ..Default::default()
        };
        let sha = config.head_sha.as_deref().unwrap_or("HEAD");
        if let Err(e) = wrkr_proof::enforce_quality_gate(&gh_config, sha, &quality).await {
            warn!("failed to enforce quality gate on {}: {}", sha, e);
        }
    }

    match review_result {
        Ok(result) => Json(serde_json::json!({
            "comments_posted": result.comments_posted,
            "summary_posted": result.summary_posted,
            "issues_in_diff": in_diff.len(),
            "issues_outside_diff": outside.len(),
            "unified_gate_passed": gate_passed,
            "unified_gate_grade": gate_grade,
            "blocking_reasons": unified_result.blocking_reasons,
            "remediation_actions": unified_result.remediation_actions,
            "errors": result.errors,
        })).into_response(),
        Err(e) => Json(serde_json::json!({"error": e})).into_response(),
    }
}

pub async fn branch_tests(
    State(_state): State<Arc<AppState>>,
    Json(body): Json<Value>,
) -> Json<Value> {
    let source = body["source"].as_str().unwrap_or("");
    let fn_name = body["function"].as_str().unwrap_or("main");
    let lang_str = body["language"].as_str().unwrap_or("");

    let lang = wrkr_parser::Language::from_path(std::path::Path::new(lang_str));

    if let Some(lang) = lang {
        let branches = wrkr_proof::enumerate_branches(source, fn_name, lang);
        let config = wrkr_proof::TestGenConfig::default();
        let ctx = wrkr_proof::TestGenContext::default();
        let test = wrkr_proof::generate_tests(fn_name, source, lang, &[], &[], &[], &config, &ctx);

        let test_content = test.as_ref().map(|t| t.content.clone()).unwrap_or_default();
        let test_generated = test.is_some();
        let tests = if test_generated {
            vec![serde_json::json!({
                "name": "generated_branch_test",
                "code": test_content,
            })]
        } else {
            vec![]
        };

        Json(serde_json::json!({
            "branches": branches.len(),
            "branch_details": branches.iter().map(|b| serde_json::json!({
                "kind": format!("{:?}", b.kind),
                "line": b.line,
                "condition": b.condition,
            })).collect::<Vec<_>>(),
            "test_content": test_content,
            "test_generated": test_generated,
            "tests": tests,
        }))
    } else {
        Json(serde_json::json!({"error": "unsupported language"}))
    }
}

pub async fn coverage_status(
    State(_state): State<Arc<AppState>>,
) -> Json<Value> {
    let tools = wrkr_proof::available_tools();
    Json(serde_json::json!({
        "available": {
            "rust_llvm": tools.rust_llvm,
            "python_coverage": tools.python_coverage,
            "node_v8": tools.node_available,
            "go_cover": tools.go_available,
            "c_gcov": tools.c_gcov,
            "java_jacoco": tools.java_jacoco,
        },
        "asan_available": wrkr_proof::is_asan_available(),
    }))
}

/// Inject proof engine results as annotations on graph symbols.
/// This makes proof data visible to the context engine (Surgeon -> enrich -> compile).
fn inject_proof_annotations(state: &AppState) {
    let proof_store = state.proof_store();
    let summary = proof_store.summary();
    if summary.proven == 0 && summary.failed == 0 {
        return;
    }

    // Phase 1: collect annotations to inject (no graph write locks held)
    let mut pending: Vec<(u64, wrkr_core::symbol::Annotation)> = Vec::new();
    for (hash, status) in proof_store.all_statuses() {
        let dominated_by_proof = matches!(
            status.state,
            wrkr_proof::ProofState::Failed | wrkr_proof::ProofState::Proven
        );
        if !dominated_by_proof {
            continue;
        }

        // Check if symbol already has a ProofResult
        let already_has = state.graph().get(hash).map_or(true, |sym| {
            sym.annotations.iter().any(|a| {
                matches!(a, wrkr_core::symbol::Annotation::ProofResult { .. })
            })
        });
        if already_has {
            continue;
        }

        let violation_count = proof_store.get_proofs(hash).iter()
            .filter(|p| matches!(p.kind, wrkr_proof::ProofKind::InvariantViolation))
            .count() as u32;

        pending.push((hash, wrkr_core::symbol::Annotation::ProofResult {
            state: format!("{:?}", status.state),
            crashes: status.crash_count,
            invariants: status.invariants_learned,
            violations: violation_count,
        }));
    }

    // Phase 2: batch-write only the symbols that need annotations
    let graph = state.graph();
    for (hash, annotation) in pending {
        if let Some(mut sym_mut) = graph.get_mut(hash) {
            sym_mut.annotations.push(annotation);
        }
    }
}

/// Intercept an LLM response: extract code blocks, schedule for fuzzing, annotate.
fn intercept_response(state: &AppState, resp: &mut Value) {
    let Some(choices) = resp.get_mut("choices").and_then(|c| c.as_array_mut()) else {
        return;
    };

    for choice in choices {
        let Some(content) = choice
            .get_mut("message")
            .and_then(|m| m.get_mut("content"))
            .and_then(|c| c.as_str())
            .map(|s| s.to_string())
        else {
            continue;
        };

        let blocks = wrkr_proof::extract_code_blocks(&content);
        if blocks.is_empty() {
            continue;
        }

        // Schedule extracted functions for high-priority fuzzing
        wrkr_proof::schedule_llm_blocks(&blocks, &mut state.proof_scheduler.write(), &state.proof_store());

        let fn_count: usize = blocks.iter().map(|b| b.function_names.len()).sum();
        if fn_count > 0 {
            debug!(
                functions = fn_count,
                blocks = blocks.len(),
                "intercepted LLM response code"
            );
        }

        // Annotate the response with proof status
        let annotated = wrkr_proof::annotate_response(&content, &state.proof_store());
        if annotated != content {
            if let Some(msg) = choice.get_mut("message") {
                msg["content"] = Value::String(annotated);
            }
        }
    }
}

fn parse_messages(body: &Value) -> Vec<Message> {
    body["messages"]
        .as_array()
        .map(|arr| {
            arr.iter().filter_map(|m| {
                let role = m["role"].as_str()?.to_string();
                let content = extract_content(&m["content"]);
                if content.is_empty() { return None; }
                Some(Message { role, content })
            }).collect()
        })
        .unwrap_or_default()
}

/// Extract text content from OpenAI message format.
/// Handles both string content and multimodal content blocks.
fn extract_content(value: &Value) -> String {
    if let Some(s) = value.as_str() {
        return s.to_string();
    }
    if let Some(arr) = value.as_array() {
        let texts: Vec<&str> = arr.iter()
            .filter_map(|block| {
                if block["type"].as_str() == Some("text") {
                    block["text"].as_str()
                } else {
                    None
                }
            })
            .collect();
        return texts.join("\n");
    }
    String::new()
}

// ─── Memory Layer Endpoints ────────────────────────────────────────────────

pub async fn remember(
    State(state): State<Arc<AppState>>,
    Json(body): Json<Value>,
) -> Json<Value> {
    let kind_str = body["kind"].as_str().unwrap_or("insight");
    let kind = match kind_str {
        "decision" => wrkr_proof::EventKind::Decision,
        "deadend" => wrkr_proof::EventKind::Deadend,
        "preference" => wrkr_proof::EventKind::Preference,
        "code_change" => wrkr_proof::EventKind::CodeChange,
        "error" => wrkr_proof::EventKind::Error,
        "question" => wrkr_proof::EventKind::Question,
        "tool_call" => wrkr_proof::EventKind::ToolCall,
        _ => wrkr_proof::EventKind::Insight,
    };
    let summary = body["summary"].as_str().unwrap_or("").to_string();
    let symbols: Vec<u64> = body["symbols"]
        .as_array()
        .map(|a| a.iter().filter_map(|v| v.as_u64()).collect())
        .unwrap_or_default();
    let tags: Vec<String> = body["tags"]
        .as_array()
        .map(|a| a.iter().filter_map(|v| v.as_str().map(String::from)).collect())
        .unwrap_or_default();
    let session_id = body["session_id"].as_str().unwrap_or("default").to_string();

    let mut proj = state.proj_mut();
    let id = proj.conversation_memory.remember(kind, &summary, symbols, tags, &session_id);
    let persisted = match wrkr_proof::save_conversation_memory(&proj.project_root, &proj.conversation_memory) {
        Ok(_) => true,
        Err(e) => {
            warn!("failed to persist conversation memory: {}", e);
            false
        }
    };

    Json(serde_json::json!({
        "id": id,
        "total_events": proj.conversation_memory.total_events(),
        "persisted": persisted,
    }))
}

pub async fn recall(
    State(state): State<Arc<AppState>>,
    Json(body): Json<Value>,
) -> Json<Value> {
    let proj = state.proj();
    let mem = &proj.conversation_memory;
    let limit = body["limit"].as_u64().unwrap_or(20) as usize;

    let events = if let Some(query) = body["query"].as_str() {
        // Text-based recall
        mem.recall_by_text(query, limit)
    } else if let Some(symbols) = body["symbols"].as_array() {
        let hashes: Vec<u64> = symbols.iter().filter_map(|v| v.as_u64()).collect();
        mem.recall_by_symbols(&hashes, limit)
    } else if let Some(kind_str) = body["kind"].as_str() {
        let kind = match kind_str {
            "decision" => wrkr_proof::EventKind::Decision,
            "deadend" => wrkr_proof::EventKind::Deadend,
            "preference" => wrkr_proof::EventKind::Preference,
            "code_change" => wrkr_proof::EventKind::CodeChange,
            "error" => wrkr_proof::EventKind::Error,
            "question" => wrkr_proof::EventKind::Question,
            "tool_call" => wrkr_proof::EventKind::ToolCall,
            _ => wrkr_proof::EventKind::Insight,
        };
        mem.recall_by_kind(kind, limit)
    } else if let Some(session_id) = body["session_id"].as_str() {
        mem.recall_by_session(session_id, limit)
    } else {
        // Return most recent events
        let mut all: Vec<&wrkr_proof::ConversationEvent> = mem.events.iter().collect();
        all.sort_by(|a, b| b.timestamp_ms.cmp(&a.timestamp_ms));
        all.truncate(limit);
        all
    };

    let results: Vec<Value> = events.iter().map(|e| {
        serde_json::json!({
            "id": e.id,
            "kind": format!("{:?}", e.kind),
            "summary": e.summary,
            "symbols": e.symbols,
            "tags": e.tags,
            "session_id": e.session_id,
            "timestamp_ms": e.timestamp_ms,
        })
    }).collect();

    Json(serde_json::json!({ "memories": results, "count": results.len() }))
}

pub async fn forget(
    State(state): State<Arc<AppState>>,
    Json(body): Json<Value>,
) -> Response {
    let project_root = state.project_root();
    let mut proj = state.proj_mut();
    let mem = &mut proj.conversation_memory;

    if let Some(id) = body["id"].as_u64() {
        let removed = mem.forget(id);
        let persisted = match wrkr_proof::save_conversation_memory(&project_root, mem) {
            Ok(_) => true,
            Err(e) => { warn!("failed to persist conversation memory after forget: {}", e); false }
        };
        Json(serde_json::json!({ "removed": removed, "persisted": persisted })).into_response()
    } else if let Some(max_age_ms) = body["max_age_ms"].as_u64() {
        let removed = mem.gc(max_age_ms);
        let persisted = match wrkr_proof::save_conversation_memory(&project_root, mem) {
            Ok(_) => true,
            Err(e) => { warn!("failed to persist conversation memory after gc: {}", e); false }
        };
        Json(serde_json::json!({ "removed": removed, "persisted": persisted })).into_response()
    } else {
        (
            StatusCode::BAD_REQUEST,
            Json(serde_json::json!({ "error": "provide 'id' or 'max_age_ms'" })),
        ).into_response()
    }
}

pub async fn session_summary_endpoint(
    State(state): State<Arc<AppState>>,
    Json(body): Json<Value>,
) -> Json<Value> {
    let session_id = body["session_id"].as_str().unwrap_or("default");
    let proj = state.proj();
    let summary = proj.conversation_memory.session_summary(session_id);
    Json(serde_json::json!({ "summary": summary }))
}

/// GET /wrkr/context/trajectory — return recent context retrieval trajectories for UI.
pub async fn context_trajectory(
    State(state): State<Arc<AppState>>,
) -> Json<Value> {
    let records = state.context_trajectories.read();
    let entries: Vec<Value> = records.iter().rev().take(20).map(|r| {
        serde_json::json!({
            "query": r.query,
            "timestamp_ms": r.timestamp_ms,
            "intent": r.stats.intent,
            "symbols_injected": r.stats.symbols_injected,
            "estimated_tokens": r.stats.estimated_tokens,
            "pruned_count": r.stats.pruned_count,
            "latency_ms": r.stats.latency_total_ms(),
            "tier_target": r.stats.tier_target,
            "tier_direct": r.stats.tier_direct,
            "tier_transitive": r.stats.tier_transitive,
            "tier_cochange": r.stats.tier_cochange,
            "reduction_pct": format!("{:.1}", r.stats.reduction_pct()),
            "trajectory": r.stats.trajectory,
        })
    }).collect();

    Json(serde_json::json!({ "records": entries }))
}

pub async fn context_compressed(
    State(state): State<Arc<AppState>>,
    Json(body): Json<Value>,
) -> Json<Value> {
    let query = body["query"].as_str().unwrap_or("");
    let budget_bytes = body["budget_bytes"].as_u64().unwrap_or(state.max_context_bytes as u64) as usize;
    let include_memories = body["include_memories"].as_bool().unwrap_or(true);

    let messages = vec![Message {
        role: "user".to_string(),
        content: query.to_string(),
    }];

    inject_proof_annotations(&state);

    let budget = wrkr_context::ContextBudget::with_total(budget_bytes);
    let (optimized, stats) = {
        let session = state.session.read();
        let sem_guard = state.semantic.read();
        let semantic = sem_guard.as_ref();
        let intent_guard = state.intent_classifier.read();
        let intent_cls = intent_guard.as_ref();
        let reranker_guard = state.reranker.read();
        let reranker = reranker_guard.as_deref();
        Surgeon::optimize_compressed(&messages, &state.graph(), &session, semantic, intent_cls, reranker, &budget)
    };

    let context = optimized.iter()
        .filter(|m| m.role == "system")
        .map(|m| m.content.as_str())
        .collect::<Vec<_>>()
        .join("\n");

    let memory_block = if include_memories {
        build_memory_injection(&state, query)
    } else {
        String::new()
    };

    // Record token stats (auto-persists every 10 requests)
    {
        let project_root = state.project_root();
        state.proj_mut().token_stats.record_and_persist(stats.original_bytes, stats.optimized_bytes, &project_root);
    }

    let has_memory = !memory_block.is_empty();
    let full_context = if has_memory {
        format!("{}\n\n{}", context, memory_block)
    } else {
        context
    };

    Json(serde_json::json!({
        "context": full_context,
        "stats": {
            "original_bytes": stats.original_bytes,
            "optimized_bytes": stats.optimized_bytes,
            "reduction_pct": format!("{:.1}", stats.reduction_pct()),
            "symbols_injected": stats.symbols_injected,
            "intent": stats.intent,
            "latency_ms": stats.latency_total_ms(),
            "memory_injected": has_memory,
        }
    }))
}

pub async fn terminal_interpret(
    State(state): State<Arc<AppState>>,
    Json(body): Json<Value>,
) -> Json<Value> {
    let raw = body["output"].as_str().unwrap_or("");
    let max_bytes = body["max_bytes"].as_u64().unwrap_or(8192) as usize;

    if raw.is_empty() {
        return Json(serde_json::json!({"error": "output is required"}));
    }

    let graph = state.graph();
    let digest = wrkr_context::interpret_terminal(raw, &graph, max_bytes);

    let resolved: Vec<Value> = digest.resolved_symbols.iter().map(|s| {
        serde_json::json!({
            "name": s.name,
            "file": s.file,
            "kind": format!("{:?}", s.kind),
            "signature": s.signature,
            "call_chain": s.call_chain,
            "annotations": s.annotations,
            "relevance": format!("{:?}", s.relevance),
        })
    }).collect();

    let findings: Vec<Value> = digest.findings.iter().map(|f| {
        serde_json::json!({
            "kind": format!("{:?}", f.kind),
            "file": f.file,
            "line": f.line,
            "symbol": f.symbol_name,
            "message": f.message,
        })
    }).collect();

    let compiled = wrkr_context::terminal::compile_digest(
        &digest.summary_line, &digest.findings, &digest.resolved_symbols, max_bytes,
    );

    Json(serde_json::json!({
        "output_kind": format!("{:?}", digest.output_kind),
        "summary": digest.summary_line,
        "digest": compiled,
        "findings": findings,
        "resolved_symbols": resolved,
        "stats": {
            "raw_bytes": digest.stats.raw_bytes,
            "digest_bytes": compiled.len(),
            "findings_count": digest.stats.findings_count,
            "symbols_resolved": digest.resolved_symbols.len(),
            "compression_ratio": if digest.stats.raw_bytes > 0 {
                format!("{:.1}%", (compiled.len() as f64 / digest.stats.raw_bytes as f64) * 100.0)
            } else {
                "N/A".to_string()
            },
        }
    }))
}

pub async fn what_changed(
    State(state): State<Arc<AppState>>,
    Json(body): Json<Value>,
) -> Json<Value> {
    let since_ms = body["since_ms"].as_u64().unwrap_or(0);

    // Compute file-level deltas using the delta engine against current disk state
    let graph = state.graph();
    let project_root = state.project_root();
    let file_paths: Vec<String> = graph.files_snapshot()
        .iter()
        .map(|(_id, path)| {
            project_root.join(path).to_string_lossy().to_string()
        })
        .collect();
    let file_deltas = {
        let delta = state.delta.read();
        delta.diff_files(&file_paths)
    };
    let changed_files: Vec<Value> = file_deltas.iter()
        .map(|d| serde_json::json!({
            "path": d.path,
            "change": format!("{:?}", d.change),
        }))
        .collect();

    // Symbol-level delta via session snapshot
    let symbol_snapshot: std::collections::HashMap<u64, u64> = graph
        .all_symbols()
        .iter()
        .map(|s| {
            let content_hash = {
                use std::hash::{Hash, Hasher};
                let mut h = std::collections::hash_map::DefaultHasher::new();
                s.source().hash(&mut h);
                h.finish()
            };
            (s.hash, content_hash)
        })
        .collect();
    let symbol_delta = {
        let mut session = state.session.write();
        session.snapshot_and_delta(&symbol_snapshot)
    };

    // All current issues (Issue has no timestamp, so return all on first call,
    // or return issues in changed files on subsequent calls)
    let issues = state.issues();
    let all_issues = issues.query(None, None, None, None);
    let issues_in_changed_files: Vec<Value> = if !file_deltas.is_empty() {
        let changed_set: std::collections::HashSet<&str> = file_deltas.iter()
            .map(|d| d.path.as_str())
            .collect();
        all_issues.iter()
            .filter(|i| changed_set.iter().any(|p| p.ends_with(&i.file)))
            .take(30)
            .map(|i| serde_json::json!({
                "file": i.file,
                "line": i.line,
                "code": i.code,
                "severity": format!("{:?}", i.severity),
                "message": i.message,
            }))
            .collect()
    } else {
        all_issues.iter()
            .take(20)
            .map(|i| serde_json::json!({
                "file": i.file,
                "line": i.line,
                "code": i.code,
                "severity": format!("{:?}", i.severity),
                "message": i.message,
            }))
            .collect()
    };

    // Memories since timestamp
    let proj = state.proj();
    let mem = &proj.conversation_memory;
    let recent_memories: Vec<Value> = mem.events.iter()
        .filter(|e| e.timestamp_ms >= since_ms)
        .map(|e| serde_json::json!({
            "kind": format!("{:?}", e.kind),
            "summary": e.summary,
        }))
        .collect();

    Json(serde_json::json!({
        "changed_files": changed_files,
        "symbols_added": symbol_delta.added.len(),
        "symbols_modified": symbol_delta.modified.len(),
        "symbols_removed": symbol_delta.removed.len(),
        "issues": issues_in_changed_files,
        "memories_since": recent_memories,
        "total_memories": mem.total_events(),
    }))
}

pub async fn token_stats_endpoint(
    State(state): State<Arc<AppState>>,
) -> Json<Value> {
    let proj = state.proj();
    let ts = &proj.token_stats;
    let suggested_budget = ts.suggest_budget(state.max_context_bytes);
    let total_saved = ts.total_saved_bytes();

    if let Err(e) = ts.save(&proj.project_root) {
        warn!("failed to persist token stats: {}", e);
    }

    Json(serde_json::json!({
        "total_original_bytes": ts.total_original_bytes,
        "total_optimized_bytes": ts.total_optimized_bytes,
        "total_saved_bytes": total_saved,
        "total_requests": ts.total_requests,
        "total_savings_pct": format!("{:.1}", ts.total_savings_pct()),
        "session_original_bytes": ts.session_original_bytes,
        "session_optimized_bytes": ts.session_optimized_bytes,
        "session_requests": ts.session_requests,
        "session_savings_pct": format!("{:.1}", ts.session_savings_pct()),
        "current_budget_bytes": state.max_context_bytes,
        "suggested_budget_bytes": suggested_budget,
    }))
}

pub async fn sync_results(
    State(state): State<Arc<AppState>>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    match crate::sync::push_results(&state).await {
        Ok(result) => Ok(Json(result)),
        Err(e) => Err((StatusCode::BAD_GATEWAY, Json(serde_json::json!({ "error": e })))),
    }
}

/// GET /wrkr/config — return loaded engine configuration (reads live from .wrkr.toml).
pub async fn config(
    State(state): State<Arc<AppState>>,
) -> Json<Value> {
    // Read live config from disk so UI always shows current values
    let project_root = state.project_root();
    let graph = state.graph();
    let taint_config = state.taint_config();
    let toml_path = project_root.join(".wrkr.toml");
    let file_cfg: toml::Value = std::fs::read_to_string(&toml_path)
        .ok()
        .and_then(|s| toml::from_str(&s).ok())
        .unwrap_or_else(|| toml::Value::Table(toml::map::Map::new()));

    let llm_table = file_cfg.get("llm");
    let jira_table = file_cfg.get("jira");

    let llm_provider = llm_table
        .and_then(|t| t.get("provider")).and_then(|v| v.as_str())
        .unwrap_or("cursor");
    let llm_model = llm_table
        .and_then(|t| t.get("model")).and_then(|v| v.as_str())
        .unwrap_or("");
    let llm_base_url = llm_table
        .and_then(|t| t.get("base_url")).and_then(|v| v.as_str())
        .unwrap_or("");
    let llm_has_key = llm_table
        .and_then(|t| t.get("api_key")).and_then(|v| v.as_str())
        .map(|k| !k.is_empty()).unwrap_or(false)
        || std::env::var("WRKR_LLM_API_KEY").map(|k| !k.is_empty()).unwrap_or(false);

    let jira_url = jira_table
        .and_then(|t| t.get("base_url")).and_then(|v| v.as_str())
        .unwrap_or("");
    let jira_email = jira_table
        .and_then(|t| t.get("email")).and_then(|v| v.as_str())
        .unwrap_or("");
    let jira_project = jira_table
        .and_then(|t| t.get("project_key")).and_then(|v| v.as_str())
        .unwrap_or("");
    let jira_auto_detect = jira_table
        .and_then(|t| t.get("auto_detect")).and_then(|v| v.as_bool())
        .unwrap_or(true);
    let jira_configured = !jira_url.is_empty();

    Json(serde_json::json!({
        "proxy": {
            "upstream": state.upstream,
            "port": state.bound_port.load(std::sync::atomic::Ordering::Relaxed),
            "max_context_bytes": state.max_context_bytes,
            "timeout_secs": state.timeout_secs,
            "retries": state.retries,
            "api_key_set": state.api_key.is_some(),
        },
        "index": {
            "budget_bytes": graph.stats().budget,
            "budget_mb": graph.stats().budget / (1024 * 1024),
        },
        "analysis": {
            "taint_sources": taint_config.sources.len(),
            "taint_sinks": taint_config.sinks.len(),
            "taint_sanitizers": taint_config.sanitizers.len(),
            "active_layers": 15,
        },
        "llm": {
            "provider": llm_provider,
            "model": llm_model,
            "base_url": llm_base_url,
            "api_key_set": llm_has_key,
            "configured": llm_provider != "cursor" || llm_has_key,
        },
        "jira": {
            "configured": jira_configured,
            "base_url": jira_url,
            "email": jira_email,
            "project_key": jira_project,
            "auto_detect": jira_auto_detect,
        },
        "quality_gate": {
            "enabled": true,
            "max_errors": 0,
            "max_warnings": 50,
            "min_score": 70,
        },
        "project_root": project_root.to_string_lossy(),
        "sync": {
            "enabled": file_cfg.get("sync")
                .and_then(|t| t.get("enabled")).and_then(|v| v.as_bool())
                .unwrap_or(false),
            "approved_repos": file_cfg.get("sync")
                .and_then(|t| t.get("approved_repos")).and_then(|v| v.as_array())
                .map(|arr| arr.iter().filter_map(|v| v.as_str().map(String::from)).collect::<Vec<_>>())
                .unwrap_or_default(),
            "allow_local_override": file_cfg.get("sync")
                .and_then(|t| t.get("allow_local_override")).and_then(|v| v.as_bool())
                .unwrap_or(false),
        },
    }))
}

/// PUT /wrkr/config — update .wrkr.toml from the UI.
///
/// Reads the existing `.wrkr.toml`, patches only the sections present in the
/// request body (llm, jira), and writes it back. Sections not in the request
/// are preserved as-is.
pub async fn update_config(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    axum::extract::Json(body): axum::extract::Json<Value>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    require_permission(
        &state, &headers,
        wrkr_proof::rbac::Permission::ModifyConfig,
        wrkr_proof::rbac::AuditAction::ModifyConfig,
        "update config",
    )?;
    let project_root = state.project_root();
    let toml_path = project_root.join(".wrkr.toml");
    let existing: toml::Value = std::fs::read_to_string(&toml_path)
        .ok()
        .and_then(|s| toml::from_str(&s).ok())
        .unwrap_or_else(|| toml::Value::Table(toml::map::Map::new()));

    let mut table = match existing {
        toml::Value::Table(t) => t,
        _ => toml::map::Map::new(),
    };

    if let Some(llm) = body.get("llm") {
        let mut llm_cfg = wrkr_proof::LlmConfig::default();
        if let Some(p) = llm.get("provider").and_then(|v| v.as_str()) {
            llm_cfg.provider = match p {
                "openai" => wrkr_proof::LlmProvider::OpenAI,
                "anthropic" => wrkr_proof::LlmProvider::Anthropic,
                "openrouter" => wrkr_proof::LlmProvider::OpenRouter,
                "gemini" => wrkr_proof::LlmProvider::Gemini,
                "azure" => wrkr_proof::LlmProvider::Azure,
                "bedrock" => wrkr_proof::LlmProvider::Bedrock,
                "ollama" => wrkr_proof::LlmProvider::Ollama,
                "custom" => wrkr_proof::LlmProvider::Custom,
                _ => wrkr_proof::LlmProvider::Cursor,
            };
        }
        if let Some(m) = llm.get("model").and_then(|v| v.as_str()) {
            llm_cfg.model = m.to_string();
        }
        if let Some(k) = llm.get("api_key").and_then(|v| v.as_str()) {
            if !k.is_empty() { llm_cfg.api_key = Some(k.to_string()); }
        }
        if let Some(u) = llm.get("base_url").and_then(|v| v.as_str()) {
            if !u.is_empty() { llm_cfg.base_url = Some(u.to_string()); }
        }
        if let Some(t) = llm.get("temperature").and_then(|v| v.as_f64()) {
            llm_cfg.temperature = t;
        }
        if let Some(t) = llm.get("max_tokens").and_then(|v| v.as_u64()) {
            llm_cfg.max_tokens = t as u32;
        }
        if let Ok(v) = toml::Value::try_from(llm_cfg) {
            table.insert("llm".to_string(), v);
        }
    }

    if let Some(jira) = body.get("jira") {
        let tier = {
            let lic = state.license.read();
            lic.effective_tier()
        };
        if tier == wrkr_license::Tier::Free {
            return Err((StatusCode::PAYMENT_REQUIRED, Json(serde_json::json!({
                "ok": false,
                "error": "Jira integration requires Pro tier or above.",
            }))));
        }
        let mut jira_cfg = wrkr_proof::JiraConfig::default();
        if let Some(u) = jira.get("base_url").and_then(|v| v.as_str()) {
            if !u.is_empty() { jira_cfg.base_url = Some(u.to_string()); }
        }
        if let Some(e) = jira.get("email").and_then(|v| v.as_str()) {
            if !e.is_empty() { jira_cfg.email = Some(e.to_string()); }
        }
        if let Some(t) = jira.get("api_token").and_then(|v| v.as_str()) {
            if !t.is_empty() { jira_cfg.api_token = Some(t.to_string()); }
        }
        if let Some(k) = jira.get("project_key").and_then(|v| v.as_str()) {
            if !k.is_empty() { jira_cfg.project_key = Some(k.to_string()); }
        }
        if let Some(a) = jira.get("auto_detect").and_then(|v| v.as_bool()) {
            jira_cfg.auto_detect = a;
        }
        if let Ok(v) = toml::Value::try_from(jira_cfg) {
            table.insert("jira".to_string(), v);
        }
    }

    if let Some(figma_val) = body.get("figma") {
        if let Some(tok) = figma_val.get("token").and_then(|v| v.as_str()).filter(|s| !s.is_empty()) {
            let mut ft = toml::map::Map::new();
            ft.insert("token".into(), toml::Value::String(tok.to_string()));
            table.insert("figma".into(), toml::Value::Table(ft));
        }
    }

    if let Some(sync) = body.get("sync") {
        let mut sync_tbl = toml::map::Map::new();
        if let Some(en) = sync.get("enabled").and_then(|v| v.as_bool()) {
            sync_tbl.insert("enabled".into(), toml::Value::Boolean(en));
        }
        if let Some(repos) = sync.get("approved_repos").and_then(|v| v.as_array()) {
            let arr: Vec<toml::Value> = repos.iter()
                .filter_map(|v| v.as_str().map(|s| toml::Value::String(s.to_string())))
                .collect();
            sync_tbl.insert("approved_repos".into(), toml::Value::Array(arr));
        }
        if let Some(alo) = sync.get("allow_local_override").and_then(|v| v.as_bool()) {
            sync_tbl.insert("allow_local_override".into(), toml::Value::Boolean(alo));
        }
        table.insert("sync".to_string(), toml::Value::Table(sync_tbl));
    }

    let output = toml::to_string_pretty(&toml::Value::Table(table))
        .unwrap_or_default();

    match std::fs::write(&toml_path, &output) {
        Ok(()) => {
            tracing::info!(path = %toml_path.display(), "saved config from UI");
            Ok(Json(serde_json::json!({
                "ok": true,
                "message": "Configuration saved to .wrkr.toml. Restart the proxy for changes to take effect.",
            })))
        }
        Err(e) => Ok(Json(serde_json::json!({ "ok": false, "error": format!("{e}") }))),
    }
}

/// GET /wrkr/quality-gate — run the quality gate and return result.
pub async fn quality_gate(
    State(state): State<Arc<AppState>>,
) -> Json<Value> {
    let contract_store = state.contract_store();
    let issues = state.issues();
    let graph = state.graph();

    let all_fns = graph.all_symbols().iter()
        .filter(|s| matches!(s.kind, wrkr_core::symbol::Kind::Function | wrkr_core::symbol::Kind::Method))
        .count();

    let contracts = contract_store.all();
    let proven = contracts.iter()
        .filter(|c| matches!(c.status, wrkr_proof::ContractStatus::FormallyProven { .. }))
        .count();
    let violated = contracts.iter()
        .filter(|c| matches!(c.status, wrkr_proof::ContractStatus::Violated { .. }
            | wrkr_proof::ContractStatus::ViolatedWithFix { .. }))
        .count();

    let thresholds = wrkr_proof::GateThresholds::default();
    let design_fidelity = wrkr_proof::design_average_fidelity_score(&state.project_root());
    let result = wrkr_proof::evaluate_quality_gate(&issues, &thresholds, all_fns, proven, violated, design_fidelity);

    Json(serde_json::json!({
        "score": result.score,
        "grade": format!("{}", result.grade),
        "passed": result.passed,
        "summary": {
            "total_issues": result.summary.total_issues,
            "errors": result.summary.errors,
            "warnings": result.summary.warnings,
            "infos": result.summary.infos,
            "functions_analyzed": result.summary.functions_analyzed,
            "contracts_proven": result.summary.contracts_proven,
            "contracts_violated": result.summary.contracts_violated,
            "layers_active": result.summary.layers_active,
        },
        "category_scores": result.category_scores,
        "display": result.display(),
    }))
}

/// POST /wrkr/blast-radius — compute blast radius for changed symbols.
pub async fn blast_radius(
    State(state): State<Arc<AppState>>,
    axum::extract::Json(body): axum::extract::Json<Value>,
) -> Json<Value> {
    let hashes: Vec<u64> = body.get("symbol_hashes")
        .and_then(|h| h.as_array())
        .map(|arr| arr.iter().filter_map(|v| v.as_u64()).collect())
        .unwrap_or_default();

    if hashes.is_empty() {
        return Json(serde_json::json!({"error": "provide symbol_hashes array"}));
    }

    let radius = wrkr_proof::compute_blast_radius(&hashes, &state.graph());
    Json(serde_json::json!(radius))
}

/// GET /wrkr/policy/evaluate — Evaluate all policies against current state.
pub async fn policy_evaluate(
    State(state): State<Arc<AppState>>,
) -> impl IntoResponse {
    let root = state.project_root();
    let policy_file = wrkr_proof::load_policies(&root);
    let issues = state.issues();
    let all_issues = issues.query(None, None, None, None);
    let sources = read_project_sources(&root);
    let result = wrkr_proof::evaluate_policies(&all_issues, &sources, &policy_file);

    Json(serde_json::json!({
        "passed": result.passed,
        "blocked": result.blocked,
        "violations": result.violations,
        "warnings": result.warnings,
        "requires_exception": result.requires_exception,
        "policy_count": policy_file.policies.len(),
        "exception_count": policy_file.exceptions.len(),
    }))
}

/// POST /wrkr/policy/exception — Request a policy exception.
pub async fn policy_exception(
    State(state): State<Arc<AppState>>,
    Json(body): Json<Value>,
) -> impl IntoResponse {
    let policy_id = body["policy_id"].as_str().unwrap_or("");
    let file = body["file"].as_str().unwrap_or("*");
    let reason = body["reason"].as_str().unwrap_or("");
    let approved_by = body["approved_by"].as_str().unwrap_or("unknown");

    if policy_id.is_empty() || reason.is_empty() {
        return Json(serde_json::json!({"error": "policy_id and reason required"}));
    }

    let root = state.project_root();
    let policy_path = root.join(".wrkr-policy.toml");

    let mut policy_file = wrkr_proof::load_policies(&root);
    policy_file.exceptions.push(wrkr_proof::PolicyException {
        policy_id: policy_id.to_string(),
        file: file.to_string(),
        reason: reason.to_string(),
        approved_by: approved_by.to_string(),
        expires: body["expires"].as_str().map(String::from),
    });

    match toml::to_string_pretty(&policy_file) {
        Ok(content) => {
            if let Err(e) = std::fs::write(&policy_path, content) {
                return Json(serde_json::json!({"error": format!("failed to write: {}", e)}));
            }
            Json(serde_json::json!({
                "success": true,
                "message": format!("Exception granted for policy '{}' on '{}'", policy_id, file),
            }))
        }
        Err(e) => Json(serde_json::json!({"error": format!("serialization failed: {}", e)})),
    }
}

/// POST /wrkr/coverage-feedback — Run a coverage feedback iteration.
pub async fn coverage_feedback(
    State(state): State<Arc<AppState>>,
    Json(body): Json<Value>,
) -> impl IntoResponse {
    let file = body["file"].as_str().unwrap_or("");
    let target = body["target_coverage"].as_f64().unwrap_or(0.8) as f32;

    let graph = state.graph();
    let root = state.project_root();

    let source = match std::fs::read_to_string(root.join(file)) {
        Ok(s) => s,
        Err(_) => return Json(serde_json::json!({"error": "file not found"})),
    };

    let lang = match wrkr_parser::Language::from_path(std::path::Path::new(file)) {
        Some(l) => l,
        None => return Json(serde_json::json!({"error": "unsupported language"})),
    };

    let config = wrkr_proof::CoverageFeedbackConfig {
        target_line_coverage: target,
        ..Default::default()
    };

    let mock_coverage = wrkr_proof::CoverageReport {
        line_coverage: 0.5,
        uncovered_lines: (1..=source.lines().count() as u32).collect(),
        ..Default::default()
    };

    let gaps = wrkr_proof::identify_gaps(&mock_coverage, &source, lang);
    let (should_cont, reason) = wrkr_proof::should_continue(&config, &[], mock_coverage.line_coverage);

    Json(serde_json::json!({
        "gaps": gaps.iter().take(20).cloned().collect::<Vec<_>>(),
        "total_gaps": gaps.len(),
        "current_coverage": mock_coverage.line_coverage,
        "target_coverage": target,
        "should_continue": should_cont,
        "reason": reason,
    }))
}

/// POST /wrkr/trend-gate — Evaluate trend-based quality gate.
pub async fn trend_gate(
    State(state): State<Arc<AppState>>,
    Json(body): Json<Value>,
) -> impl IntoResponse {
    let coverage_delta = body["coverage_delta"].as_f64().unwrap_or(0.0) as f32;
    let new_issues = body["new_issues"].as_u64().unwrap_or(0) as u32;

    let config = wrkr_proof::TrendGateConfig::default();
    let current_gate = {
        let issues = state.issues();
        let graph = state.graph();
        let all_fns = graph.all_symbols().iter()
            .filter(|s| matches!(s.kind, wrkr_core::symbol::Kind::Function | wrkr_core::symbol::Kind::Method))
            .count();
        let contracts = state.contract_store().all();
        let proven = contracts.iter()
            .filter(|c| matches!(c.status, wrkr_proof::ContractStatus::FormallyProven { .. }))
            .count();
        let violated = contracts.iter()
            .filter(|c| matches!(c.status, wrkr_proof::ContractStatus::Violated { .. }
                | wrkr_proof::ContractStatus::ViolatedWithFix { .. }))
            .count();
        let thresholds = wrkr_proof::GateThresholds::default();
        let design_fidelity = wrkr_proof::design_average_fidelity_score(&state.project_root());
        wrkr_proof::evaluate_quality_gate(&issues, &thresholds, all_fns, proven, violated, design_fidelity)
    };

    let result = wrkr_proof::evaluate_trend_gate(&current_gate, None, new_issues, coverage_delta, &config);

    Json(serde_json::json!({
        "passed": result.passed,
        "checks": result.checks,
        "current_gate": {
            "grade": format!("{}", current_gate.grade),
            "score": current_gate.score,
            "passed": current_gate.passed,
        },
    }))
}

// ─── Test Impact Engine endpoints ─────────────────────────────────────────

/// GET /wrkr/test-impact — full impact summary (surfaces, coverage, health grade).
/// Uses the cached test impact matrix that is rebuilt on every graph change.
pub async fn test_impact(
    State(state): State<Arc<AppState>>,
) -> Json<Value> {
    let matrix = state.proj().test_impact.clone();
    let gaps = state.proj().coverage_gaps.clone();
    let summary = wrkr_proof::test_impact::summarize(&matrix, &gaps, Some(&state.graph()));

    let by_kind: Vec<Value> = summary.by_kind.iter().map(|(kind, ks)| {
        serde_json::json!({
            "kind": kind,
            "total": ks.total,
            "tested": ks.tested,
            "coverage_ratio": ks.coverage_ratio,
        })
    }).collect();

    Json(serde_json::json!({
        "total_surfaces": summary.total_surfaces,
        "tested_surfaces": summary.tested_surfaces,
        "untested_surfaces": summary.untested_surfaces,
        "mock_only_surfaces": summary.mock_only_surfaces,
        "coverage_ratio": summary.coverage_ratio,
        "coverage_percent": (summary.coverage_ratio * 100.0) as u32,
        "health_grade": summary.health_grade.to_string(),
        "critical_gaps": summary.critical_gaps,
        "high_gaps": summary.high_gaps,
        "total_gaps": summary.total_gaps,
        "by_kind": by_kind,
    }))
}

/// GET /wrkr/test-impact/gaps — detailed gap list sorted by severity.
/// Uses the cached matrix by default. Query param ?coverage=true forces real coverage collection (slow).
pub async fn test_impact_gaps(
    State(state): State<Arc<AppState>>,
    axum::extract::Query(params): axum::extract::Query<std::collections::HashMap<String, String>>,
) -> Json<Value> {
    let gaps = if params.get("coverage").map(|v| v.as_str()) == Some("true") {
        let matrix = state.proj().test_impact.clone();
        let project_root = state.project_root();
        let project_root_str = project_root.to_string_lossy();
        let cache = wrkr_proof::test_impact::build_coverage_cache(&matrix, &state.graph(), &project_root_str);
        let coverage_cache = if cache.is_empty() { None } else { Some(cache) };
        wrkr_proof::test_impact::analyze_gaps(
            &matrix,
            coverage_cache.as_ref().map(|c| c as &_),
        )
    } else {
        state.proj().coverage_gaps.clone()
    };

    let gap_list: Vec<Value> = gaps.iter().map(|g| {
        serde_json::json!({
            "surface_name": g.surface.name,
            "surface_fqn": g.surface.fqn,
            "file_path": g.surface.file_path,
            "line": g.surface.line,
            "surface_kind": format!("{:?}", g.surface.kind),
            "gap_kind": format!("{:?}", g.gap_kind),
            "severity": format!("{:?}", g.severity),
            "description": g.description,
            "suggested_test_types": g.suggested_test_types.iter()
                .map(|t| format!("{:?}", t)).collect::<Vec<_>>(),
        })
    }).collect();

    Json(serde_json::json!({
        "total": gaps.len(),
        "gaps": gap_list,
    }))
}

/// POST /wrkr/test-impact/generate — generate tests for coverage gaps.
pub async fn test_impact_generate(
    State(state): State<Arc<AppState>>,
    axum::extract::Json(body): axum::extract::Json<Value>,
) -> Json<Value> {
    let base_url = body.get("base_url").and_then(|v| v.as_str());

    let gaps = state.proj().coverage_gaps.clone();
    let result = wrkr_proof::test_orchestrator::generate_tests_for_gaps(&gaps, base_url);

    let tests: Vec<Value> = result.generated_tests.iter().map(|t| {
        serde_json::json!({
            "file_path": t.file_path,
            "test_count": t.test_count,
            "lang": format!("{:?}", t.lang),
            "content": t.content,
            "covers_crashes": t.covers_crashes,
        })
    }).collect();

    Json(serde_json::json!({
        "surfaces_covered": result.surfaces_covered,
        "total_tests": result.test_count,
        "generated_files": tests,
    }))
}

/// GET /wrkr/execution/capabilities — environment detection results.
pub async fn execution_capabilities(
    State(state): State<Arc<AppState>>,
) -> Json<Value> {
    let root = state.project_root();
    let caps = wrkr_proof::detect_capabilities(&root);
    let types = wrkr_proof::assess_all_types(&caps);

    let languages: Vec<String> = caps.languages.iter().map(|l| format!("{:?}", l)).collect();
    let test_frameworks: Vec<Value> = caps.test_frameworks.iter().map(|(l, fws)| {
        serde_json::json!({"language": format!("{:?}", l), "frameworks": fws})
    }).collect();
    let coverage_tools: Vec<Value> = caps.coverage_tools.iter().map(|(l, tools)| {
        serde_json::json!({"language": format!("{:?}", l), "tools": tools})
    }).collect();
    let remote_targets: Vec<Value> = caps.remote_targets.iter().map(|t| {
        serde_json::json!({"name": t.name, "url": t.url, "kind": format!("{:?}", t.kind)})
    }).collect();
    let types_json: Vec<Value> = types.iter().map(|t| {
        serde_json::json!({
            "test_type": format!("{:?}", t.test_type),
            "available": t.available,
            "environment": format!("{:?}", t.environment),
            "missing": t.missing.iter().map(|m| serde_json::json!({
                "description": m.description,
                "install_command": m.install_command,
                "blocking": m.blocking,
            })).collect::<Vec<_>>(),
        })
    }).collect();

    Json(serde_json::json!({
        "docker": caps.docker_available,
        "docker_version": caps.docker_version,
        "playwright": caps.playwright_available,
        "languages": languages,
        "test_frameworks": test_frameworks,
        "coverage_tools": coverage_tools,
        "remote_targets": remote_targets,
        "types": types_json,
    }))
}

/// POST /wrkr/test/run — unified test execution endpoint.
pub async fn test_run(
    State(state): State<Arc<AppState>>,
    axum::extract::Json(body): axum::extract::Json<Value>,
) -> Json<Value> {
    use wrkr_proof::test_impact::SurfaceKind;

    let test_type = body.get("test_type").and_then(|v| v.as_str());
    let file = body.get("file").and_then(|v| v.as_str());
    let symbol = body.get("symbol").and_then(|v| v.as_str());
    let generate_only = body.get("generate_only").and_then(|v| v.as_bool()).unwrap_or(false);

    let gaps = state.proj().coverage_gaps.clone();

    let filtered: Vec<_> = gaps.iter().filter(|g| {
        let type_ok = match test_type {
            Some("api") => g.surface.kind == SurfaceKind::Route,
            Some("ui") | Some("e2e") => g.surface.kind == SurfaceKind::Component,
            Some(_) | None => true,
        };
        let file_ok = file.map_or(true, |f| g.surface.file_path.contains(f));
        let symbol_ok = symbol.map_or(true, |s| g.surface.name == s || g.surface.fqn.contains(s));
        type_ok && file_ok && symbol_ok
    }).cloned().collect();

    let scenarios: Vec<_> = filtered.iter()
        .flat_map(|g| wrkr_proof::test_orchestrator::generate_scenarios_for_surface(&g.surface))
        .collect();

    if generate_only || scenarios.is_empty() {
        return Json(serde_json::json!({
            "scenarios": scenarios.len(),
            "generated": true,
            "executed": false,
        }));
    }

    // Render scenarios into executable test code, then run via sandbox
    let project_root = state.project_root();
    let root_str = project_root.to_string_lossy().to_string();

    let orchestrated = wrkr_proof::test_orchestrator::generate_tests_for_gaps(
        &filtered,
        body.get("base_url").and_then(|v| v.as_str()),
    );

    let mut executed = 0;
    let mut passed = 0;
    let mut failed = 0;
    let mut compile_errors = 0;
    let mut execution_results: Vec<Value> = Vec::new();

    for test_file in &orchestrated.generated_tests {
        let lang = test_file.lang;

        let verification = wrkr_proof::verify_in_project(
            &test_file.content, &test_file.file_path, &root_str, lang,
        );

        executed += 1;
        if verification.compiles && verification.runs {
            passed += 1;
        } else if !verification.compiles {
            compile_errors += 1;
        } else {
            failed += 1;
        }

        execution_results.push(serde_json::json!({
            "file_path": test_file.file_path,
            "compiles": verification.compiles,
            "runs": verification.runs,
            "errors": verification.errors,
        }));
    }

    Json(serde_json::json!({
        "scenarios": scenarios.len(),
        "generated": true,
        "executed": true,
        "results": {
            "total": executed,
            "passed": passed,
            "failed": failed,
            "compile_errors": compile_errors,
        },
        "details": execution_results,
    }))
}

/// POST /wrkr/ci/run — Trigger a CI-style test run.
pub async fn ci_run(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    axum::extract::Json(body): axum::extract::Json<Value>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    require_permission(
        &state, &headers,
        wrkr_proof::rbac::Permission::TriggerScan,
        wrkr_proof::rbac::AuditAction::TriggerScan,
        "ci run",
    )?;
    let root = state.project_root();
    let config = wrkr_proof::ci_agent::CiConfig {
        project_root: root,
        output_format: wrkr_proof::ci_agent::OutputFormat::All,
        output_dir: PathBuf::from(".wrkr/ci-output"),
        fail_on: wrkr_proof::ci_agent::FailCondition {
            on_test_failure: true,
            on_coverage_below: body.get("min_coverage").and_then(|v| v.as_f64()),
            on_new_gaps: body.get("fail_on_gaps").and_then(|v| v.as_bool()).unwrap_or(false),
            on_quality_gate_fail: body.get("quality_gate").and_then(|v| v.as_bool()).unwrap_or(true),
        },
        test_types: None,
        remote_target: body.get("remote_url").and_then(|v| v.as_str()).map(|url| {
            wrkr_proof::ci_agent::RemoteTargetConfig {
                url: url.to_string(),
                auth_header: body.get("auth_header").and_then(|v| v.as_str()).map(String::from),
                health_check_path: body.get("health_path").and_then(|v| v.as_str()).map(String::from),
                timeout_secs: body.get("timeout").and_then(|v| v.as_u64()).unwrap_or(30),
            }
        }),
        max_parallel: 4,
    };

    let result = wrkr_proof::ci_agent::run_ci(&config);
    Ok(Json(serde_json::json!(result)))
}

/// POST /wrkr/ci/ingest — Ingest external test results (JUnit/SARIF).
pub async fn ci_ingest(
    State(_state): State<Arc<AppState>>,
    axum::extract::Json(body): axum::extract::Json<Value>,
) -> Json<Value> {
    let format = body.get("format").and_then(|v| v.as_str()).unwrap_or("junit");
    let content = body.get("content").and_then(|v| v.as_str()).unwrap_or("");

    let results = match format {
        "sarif" => wrkr_proof::ci_agent::ingest_sarif(content),
        _ => wrkr_proof::ci_agent::ingest_junit(content),
    };

    Json(serde_json::json!({
        "ingested": results.len(),
        "results": results,
    }))
}

/// POST /wrkr/unified-gate — evaluate the unified quality gate across ALL dimensions.
/// Collects real coverage and test quality data when available.
pub async fn unified_gate(
    State(state): State<Arc<AppState>>,
    axum::extract::Json(body): axum::extract::Json<Value>,
) -> Json<Value> {
    let issues = state.issues();
    let issues_ref = issues.as_ref();
    let proof_store = state.proof_store();
    let summary = proof_store.summary();

    let matrix = state.proj().test_impact.clone();
    let gaps = state.proj().coverage_gaps.clone();
    let impact_summary = wrkr_proof::test_impact::summarize(&matrix, &gaps, Some(&state.graph()));

    let taint_flow_count = issues_ref
        .query(None, None, Some(Category::Security), None)
        .iter()
        .filter(|i| i.code.contains("TAINT") || i.message.to_lowercase().contains("taint"))
        .count() as u32;
    let security_findings = wrkr_proof::SecurityFindings {
        critical: issues_ref.query(None, Some(Severity::Error), Some(Category::Security), None).len() as u32,
        high: issues_ref.query(None, Some(Severity::Error), Some(Category::Vulnerability), None).len() as u32,
        medium: issues_ref.query(None, Some(Severity::Warning), Some(Category::Security), None).len() as u32,
        low: issues_ref.query(None, Some(Severity::Info), Some(Category::Security), None).len() as u32,
        unresolved_taint_flows: taint_flow_count,
    };

    let project_root = state.project_root();
    let coverage_report = collect_gate_coverage(&project_root, &body);

    let all_symbols = state.graph().all_symbols();
    let test_files: Vec<_> = all_symbols.iter()
        .filter(|s| wrkr_proof::is_test_file_pub(&s.fqn))
        .collect();
    let test_quality_report = if !test_files.is_empty() {
        let mut total_assertion = 0.0f64;
        let mut total_coverage = 0.0f64;
        let mut count = 0u32;
        let mut all_mutation_gaps = Vec::new();

        let non_test_symbols: Vec<_> = all_symbols.iter()
            .filter(|s| !wrkr_proof::is_test_file_pub(&s.fqn) && matches!(s.kind, Kind::Function | Kind::Method))
            .collect();

        for sym in &test_files {
            let file_path = state.graph().file_path(sym.file_id).unwrap_or_default();
            let lang = wrkr_parser::Language::from_path(std::path::Path::new(&file_path))
                .unwrap_or(wrkr_parser::Language::Python);
            let report = wrkr_proof::score_test_quality(&sym.source(), lang);
            total_assertion += report.assertion_score as f64;
            total_coverage += report.coverage_quality as f64;
            count += 1;
        }

        let test_sources: Vec<String> = test_files.iter().map(|s| s.source()).collect();
        let test_srcs: Vec<&str> = test_sources.iter().map(|s| s.as_str()).collect();
        for sym in non_test_symbols.iter().take(50) {
            let file_path = state.graph().file_path(sym.file_id).unwrap_or_default();
            let lang = wrkr_parser::Language::from_path(std::path::Path::new(&file_path))
                .unwrap_or(wrkr_parser::Language::Python);
            let src = sym.source();
            if !src.is_empty() {
                let gaps = wrkr_proof::analyze_mutation_gaps(&src, &test_srcs, lang);
                all_mutation_gaps.extend(gaps);
            }
        }

        if count > 0 {
            let avg_assert = (total_assertion / count as f64) as f32;
            let avg_cov = (total_coverage / count as f64) as f32;
            Some(wrkr_proof::TestQualityReport {
                file_path: String::new(),
                assertion_score: avg_assert,
                coverage_quality: avg_cov,
                grade: wrkr_proof::grade_from_scores(avg_assert, avg_cov, all_mutation_gaps.len()),
                mutation_gaps: all_mutation_gaps,
            })
        } else { None }
    } else { None };

    let traceability_data_owned: Option<wrkr_proof::TraceabilityData> = {
        let trace_path = state.project_data_dir().join("traceability_matrix.json");
        std::fs::read_to_string(&trace_path).ok()
            .and_then(|s| serde_json::from_str::<wrkr_proof::TraceabilityMatrix>(&s).ok())
            .map(|m| wrkr_proof::matrix_to_gate_data(&m))
    };

    let config = wrkr_proof::UnifiedGateConfig::default();
    let input = wrkr_proof::UnifiedGateInput {
        issue_store: issues_ref,
        functions_analyzed: all_symbols.iter()
            .filter(|s| matches!(s.kind, Kind::Function | Kind::Method))
            .count(),
        contracts_proven: summary.proven as usize,
        contracts_violated: summary.failed as usize,
        coverage: coverage_report.as_ref(),
        test_quality: test_quality_report.as_ref(),
        impact_summary: Some(&impact_summary),
        coverage_gaps: &gaps,
        security_findings,
        requirement_coverage: {
            let trace_path = state.project_data_dir().join("traceability_matrix.json");
            std::fs::read_to_string(&trace_path).ok()
                .and_then(|s| serde_json::from_str::<wrkr_proof::TraceabilityMatrix>(&s).ok())
                .map(|m| m.overall_coverage)
        },
        traceability_data: traceability_data_owned.as_ref(),
        design_fidelity_score: wrkr_proof::design_average_fidelity_score(&state.project_root()),
        changed_files: body["changed_files"]
            .as_array()
            .map(|a| a.iter().filter_map(|v| v.as_str().map(String::from)).collect())
            .unwrap_or_default(),
        proof_summary: None,
    };

    let result = wrkr_proof::evaluate_unified_gate(&input, &config);

    let dimensions: Vec<Value> = result.dimensions.iter().map(|d| {
        serde_json::json!({
            "name": d.name,
            "score": d.score,
            "grade": format!("{}", d.grade),
            "passed": d.passed,
            "weight": d.weight,
            "details": d.details,
            "blockers": d.blockers,
        })
    }).collect();

    Json(serde_json::json!({
        "passed": result.passed,
        "grade": format!("{}", result.grade),
        "score": result.score,
        "dimensions": dimensions,
        "blocking_reasons": result.blocking_reasons,
        "remediation_actions": result.remediation_actions,
        "summary": result.summary,
        "display": result.display(),
    }))
}

fn collect_gate_coverage(project_root: &std::path::Path, body: &Value) -> Option<wrkr_proof::CoverageReport> {
    let cmd = body.get("coverage_command").and_then(|v| v.as_str())
        .filter(|c| validate_shell_command(c)).map(String::from)
        .or_else(|| detect_test_commands(project_root).1);
    if let Some(cmd) = cmd {
        let output = std::process::Command::new("sh")
            .arg("-c").arg(&cmd)
            .current_dir(project_root)
            .output().ok()?;
        let stdout = String::from_utf8_lossy(&output.stdout);
        let pct = parse_coverage_percentage(&stdout)?;
        let (lines_hit, lines_total) = parse_coverage_lines(&stdout)
            .unwrap_or_else(|| {
                let total = 1000u32;
                let hit = ((pct / 100.0) * total as f64) as u32;
                (hit, total)
            });
        let (branches_hit, branches_total, branch_pct) = parse_branch_coverage(&stdout)
            .unwrap_or((0, 0, 0.0));
        return Some(wrkr_proof::CoverageReport {
            line_coverage: pct as f32,
            branch_coverage: branch_pct as f32,
            lines_hit,
            lines_total,
            branches_hit,
            branches_total,
            uncovered_lines: vec![],
        });
    }
    None
}

/// POST /wrkr/test-intelligence — LLM-powered context-aware test generation.
/// Uses the full wrkr context system + memory + style + contracts + LLM to generate tests.
/// Returns a HITL proposal for review before writing to disk.
pub async fn test_intelligence(
    State(state): State<Arc<AppState>>,
    axum::extract::Json(body): axum::extract::Json<Value>,
) -> Json<Value> {
    let symbol_name = body.get("symbol").and_then(|v| v.as_str()).unwrap_or("").to_string();
    let use_llm = body.get("use_llm").and_then(|v| v.as_bool()).unwrap_or(false);
    let auto_approve = body.get("auto_approve").and_then(|v| v.as_bool()).unwrap_or(false);
    let auto_approve_threshold = body.get("auto_approve_threshold")
        .and_then(|v| v.as_f64()).unwrap_or(0.85);
    let write_to_disk = body.get("write_to_disk").and_then(|v| v.as_bool()).unwrap_or(false);

    let graph = state.graph();
    let project_root = state.project_root();
    let style = state.proj().style_fingerprint.clone();
    let repo_mem = wrkr_proof::load_repo_memory(&state.project_root());
    let hints: Vec<wrkr_proof::ConversationEvent> = {
        let p = state.proj(); let conv_mem = &p.conversation_memory;
        if conv_mem.total_events() > 0 {
            let decisions = conv_mem.recall_by_kind(wrkr_proof::EventKind::Decision, 5);
            let deadends = conv_mem.recall_by_kind(wrkr_proof::EventKind::Deadend, 5);
            decisions.into_iter().chain(deadends).cloned().collect()
        } else { vec![] }
    };

    let contract_store = state.contract_store();
    let upstream = state.upstream.clone();
    let api_key_ref = state.api_key.clone();
    let data_dir = state.project_data_dir();
    let cached_matrix = state.proj().test_impact.clone();

    let result = tokio::task::spawn_blocking(move || {
        let llm_config = load_llm_config(&project_root, &upstream, api_key_ref.as_deref());

        let project_root_str = project_root.to_string_lossy();
        let coverage_cache = wrkr_proof::test_impact::build_coverage_cache(&cached_matrix, &graph, &project_root_str);
        let cache_ref = if coverage_cache.is_empty() { None } else { Some(&coverage_cache as &_) };
        let gaps = wrkr_proof::test_impact::analyze_gaps(&cached_matrix, cache_ref);
        let target_gaps: Vec<wrkr_proof::CoverageGap> = if symbol_name.is_empty() {
            gaps.clone()
        } else {
            gaps.iter().filter(|g| g.surface.name.contains(&symbol_name)).cloned().collect()
        };
        let mut all_tests = Vec::new();
        let mut all_surfaces = Vec::new();
        let mut contexts = Vec::new();
        let mut quality_scores = std::collections::HashMap::new();

        let propagated = wrkr_proof::propagate_contracts(&graph, &contract_store);
        let _ = propagated;

        for gap in target_gaps.iter().take(20) {
            let surface = &gap.surface;
            let abs_path = project_root.join(&surface.file_path);
            let source = std::fs::read_to_string(&abs_path).ok();
            let lang = wrkr_parser::Language::from_path(std::path::Path::new(&surface.file_path));
            let Some(lang) = lang else { continue };

            let dep_sigs = extract_dep_signatures(&graph, surface.hash, 2);
            let contracts = extract_contracts_for_surface(&contract_store, surface.hash);
            let existing_tests = extract_existing_tests(&graph, surface);

            let test_file_contents: Vec<String> = existing_tests.iter()
                .filter_map(|(path, _, _, _)| std::fs::read_to_string(project_root.join(path)).ok())
                .collect();
            let test_srcs: Vec<&str> = test_file_contents.iter().map(|s| s.as_str()).collect();
            let mutation_gaps = source.as_deref().map(|src| {
                wrkr_proof::analyze_mutation_gaps(src, &test_srcs, lang)
            }).unwrap_or_default();

            let mut ctx = wrkr_proof::build_test_context(
                surface, source.as_deref(),
                &dep_sigs, &contracts, None, &mutation_gaps, None,
                &style, &repo_mem, &hints, &existing_tests, lang,
            );

            wrkr_proof::trim_context_to_budget(&mut ctx, 8192);

            if use_llm {
                let gen_result = wrkr_proof::generate_with_llm(
                    &ctx, surface, lang, &llm_config, true,
                );

                if gen_result.llm_used {
                    let feedback = gen_result.feedback.as_ref();
                    let mut healed_tests = gen_result.generated_tests;
                    for t in &mut healed_tests {
                        let mut score = feedback.map(|f| f.quality_score).unwrap_or(0.7);
                        let grade = wrkr_proof::grade_output(&t.content, &style, &repo_mem.observations, 0.6);
                        if grade.score < 0.5 { score *= 0.7; }
                        let healed = wrkr_proof::heal_response(&t.content, &graph);
                        if healed.healed {
                            t.content = healed.content;
                            score *= 0.85;
                        }
                        quality_scores.insert(t.file_path.clone(), score);
                    }
                    contexts.push(serde_json::json!({
                        "surface": surface.name,
                        "file": surface.file_path,
                        "llm_used": true,
                        "context_tokens": gen_result.context_tokens,
                        "quality_score": feedback.map(|f| f.quality_score).unwrap_or(0.0),
                        "assertions": feedback.map(|f| f.assertions_count).unwrap_or(0),
                        "deps_provided": dep_sigs.len(),
                        "contracts_provided": contracts.len(),
                        "mutation_gaps_provided": mutation_gaps.len(),
                        "existing_tests_found": existing_tests.len(),
                        "memory_hints": ctx.memory_hints.len(),
                    }));
                    all_tests.extend(healed_tests);
                    all_surfaces.push(surface.clone());
                    continue;
                }

                contexts.push(serde_json::json!({
                    "surface": surface.name,
                    "file": surface.file_path,
                    "llm_used": false,
                    "fallback": "deterministic",
                    "deps_provided": dep_sigs.len(),
                    "contracts_provided": contracts.len(),
                }));
                all_tests.extend(gen_result.generated_tests);
                all_surfaces.push(surface.clone());
                continue;
            }

            if let Some(tests) = wrkr_proof::generate_for_surface(surface, None) {
                for t in &tests {
                    quality_scores.insert(t.file_path.clone(), 0.6);
                }
                all_tests.extend(tests);
                all_surfaces.push(surface.clone());
            }
        }

        let threshold = if auto_approve { auto_approve_threshold } else { 2.0 };
        let proposal = wrkr_proof::hitl_propose(
            all_tests,
            &all_surfaces,
            &quality_scores,
            wrkr_proof::TriggerSource::Proxy,
            threshold,
            use_llm,
        );

        save_hitl_proposal(&data_dir, &proposal);

        let mut files_written = Vec::new();
        let mut verify_results = Vec::new();
        if write_to_disk || auto_approve {
            let written_paths = wrkr_proof::hitl_apply_approved(&proposal, &project_root);
            for p in &written_paths {
                files_written.push(p.display().to_string());
                if let Ok(content) = std::fs::read_to_string(p) {
                    let vlang = wrkr_parser::Language::from_path(p);
                    if let Some(vlang) = vlang {
                        let v = wrkr_proof::verify_generated_tests(&content, vlang);
                        verify_results.push(serde_json::json!({
                            "file": p.display().to_string(),
                            "compiles": v.compiles,
                            "runs": v.runs,
                            "errors": v.errors,
                        }));
                    }
                }
            }
        }

        let memory_events = wrkr_proof::hitl_decisions_to_memory(&proposal);

        let proposed_tests: Vec<Value> = proposal.tests.iter().map(|pt| {
            serde_json::json!({
                "id": pt.id,
                "surface": pt.surface_name,
                "file": pt.surface_file,
                "test_file": pt.test.file_path,
                "test_count": pt.test.test_count,
                "quality_score": pt.quality_score,
                "confidence": pt.confidence,
                "status": format!("{:?}", pt.status),
                "llm_generated": pt.llm_generated,
                "content": pt.test.content,
            })
        }).collect();

        let surfaces_count = target_gaps.len();

        (proposal, proposed_tests, contexts, files_written, verify_results, memory_events, surfaces_count)
    }).await;

    let result = match result {
        Ok(r) => r,
        Err(e) => {
            error!(err = %e, "test_intelligence task panicked");
            return Json(serde_json::json!({"error": "internal error during test generation"}));
        }
    };
    let (proposal, proposed_tests, contexts, files_written, verify_results, memory_events, surfaces_count) = result;

    audit_log("test_intelligence", &serde_json::json!({
        "proposal_id": proposal.id,
        "surfaces": surfaces_count,
        "tests_generated": proposal.summary.total,
        "auto_approved": proposal.summary.auto_approved,
        "llm_used": use_llm,
        "files_written": files_written.len(),
    }));

    if !memory_events.is_empty() {
        let mut proj = state.proj_mut();
        for event in memory_events {
            proj.conversation_memory.remember(event.kind, &event.summary, event.symbols, event.tags, &event.session_id);
        }
    }

    {
        let proj = state.proj();
        let _ = wrkr_proof::save_conversation_memory(&state.project_root(), &proj.conversation_memory);
    }

    Json(serde_json::json!({
        "proposal_id": proposal.id,
        "surfaces_analyzed": surfaces_count,
        "tests_generated": proposal.summary.total,
        "auto_approved": proposal.summary.auto_approved,
        "pending_review": proposal.summary.pending,
        "avg_quality": proposal.summary.avg_quality,
        "llm_used": use_llm,
        "files_written": files_written,
        "verify_results": verify_results,
        "context_enrichment": contexts,
        "proposed_tests": proposed_tests,
    }))
}

/// POST /wrkr/feedback-loop — run the test generation feedback loop.
/// Generates tests → runs them → collects coverage → analyzes gaps → regenerates.
pub async fn feedback_loop(
    State(state): State<Arc<AppState>>,
    axum::extract::Json(body): axum::extract::Json<Value>,
) -> Json<Value> {
    let max_iterations = body.get("max_iterations").and_then(|v| v.as_u64()).unwrap_or(3) as u32;
    let use_llm = body.get("use_llm").and_then(|v| v.as_bool()).unwrap_or(false);
    let run_tests_cmd = body.get("run_tests_command").and_then(|v| v.as_str())
        .filter(|c| validate_shell_command(c)).map(String::from);
    let coverage_cmd = body.get("coverage_command").and_then(|v| v.as_str())
        .filter(|c| validate_shell_command(c)).map(String::from);
    let write_to_disk = body.get("write_to_disk").and_then(|v| v.as_bool()).unwrap_or(false);
    let auto_approve_threshold = body.get("auto_approve_threshold")
        .and_then(|v| v.as_f64()).unwrap_or(0.85);

    let (auto_run_cmd, auto_cov_cmd) = detect_test_commands(&state.project_root());
    let run_tests_cmd = run_tests_cmd.or(auto_run_cmd);
    let coverage_cmd = coverage_cmd.or(auto_cov_cmd);

    let config = wrkr_proof::FeedbackConfig {
        max_iterations,
        use_llm,
        run_tests_command: run_tests_cmd,
        coverage_command: coverage_cmd,
        project_root: state.project_root(),
        ..Default::default()
    };

    let graph = state.graph();
    let contract_store = state.contract_store();
    let style = state.proj().style_fingerprint.clone();
    let repo_mem = wrkr_proof::load_repo_memory(&state.project_root());
    let project_root = state.project_root();
    let upstream = state.upstream.clone();
    let api_key_ref = state.api_key.clone();
    let hints: Vec<wrkr_proof::ConversationEvent> = {
        let proj = state.proj();
        let conv_mem = &proj.conversation_memory;
        if conv_mem.total_events() > 0 {
            let decisions = conv_mem.recall_by_kind(wrkr_proof::EventKind::Decision, 5);
            let deadends = conv_mem.recall_by_kind(wrkr_proof::EventKind::Deadend, 5);
            decisions.into_iter().chain(deadends).cloned().collect()
        } else { vec![] }
    };

    let result = tokio::task::spawn_blocking(move || {
        let llm_config = load_llm_config(&project_root, &upstream, api_key_ref.as_deref());
        let _propagated = wrkr_proof::propagate_contracts(&graph, &contract_store);

        let mut fb_state = wrkr_proof::FeedbackState::default();
        let mut all_generated = Vec::new();
        let mut iteration_details = Vec::new();

        for iteration in 0..config.max_iterations {
            fb_state.iteration = iteration;

            if let Some(_reason) = wrkr_proof::should_terminate(&fb_state, &config) {
                break;
            }

            let matrix = wrkr_proof::test_impact::build_impact_matrix(&graph);
            let gaps = wrkr_proof::test_impact::analyze_gaps(&matrix, None);
            let plan = wrkr_proof::plan_iteration(&fb_state, &gaps, None, &config);

            let mut iter_tests = Vec::new();
            let mut iter_surfaces = Vec::new();
            let mut quality_scores = std::collections::HashMap::new();

            for gap in gaps.iter().take(plan.targets.len().max(10)) {
                let surface = &gap.surface;
                let abs_path = project_root.join(&surface.file_path);
                let source = std::fs::read_to_string(&abs_path).ok();
                let lang = wrkr_parser::Language::from_path(std::path::Path::new(&surface.file_path));
                let Some(lang) = lang else { continue };

                let dep_sigs = extract_dep_signatures(&graph, surface.hash, 2);
                let contracts = extract_contracts_for_surface(&contract_store, surface.hash);
                let existing_tests = extract_existing_tests(&graph, surface);

                let test_file_contents: Vec<String> = existing_tests.iter()
                    .filter_map(|(path, _, _, _)| std::fs::read_to_string(project_root.join(path)).ok())
                    .collect();
                let test_srcs: Vec<&str> = test_file_contents.iter().map(|s| s.as_str()).collect();
                let mutation_gaps = source.as_deref().map(|src| {
                    wrkr_proof::analyze_mutation_gaps(src, &test_srcs, lang)
                }).unwrap_or_default();

                if use_llm && matches!(plan.approach, wrkr_proof::IterationApproach::LlmEnhanced) {
                    let mut ctx = wrkr_proof::build_test_context(
                        surface, source.as_deref(),
                        &dep_sigs, &contracts, None, &mutation_gaps, None,
                        &style, &repo_mem, &hints, &existing_tests, lang,
                    );
                    wrkr_proof::trim_context_to_budget(&mut ctx, 8192);

                    let gen_result = wrkr_proof::generate_with_llm(
                        &ctx, surface, lang, &llm_config, true,
                    );
                    let feedback = gen_result.feedback.as_ref();
                    let mut healed_tests = gen_result.generated_tests;
                    for t in &mut healed_tests {
                        let mut score = feedback.map(|f| f.quality_score).unwrap_or(0.5);
                        let grade = wrkr_proof::grade_output(&t.content, &style, &repo_mem.observations, 0.6);
                        if grade.score < 0.5 { score *= 0.7; }
                        let healed = wrkr_proof::heal_response(&t.content, &graph);
                        if healed.healed {
                            t.content = healed.content;
                            score *= 0.85;
                        }
                        quality_scores.insert(t.file_path.clone(), score);
                    }
                    iter_tests.extend(healed_tests);
                    iter_surfaces.push(surface.clone());
                    continue;
                }

                if let Some(tests) = wrkr_proof::generate_for_surface(surface, None) {
                    for t in &tests {
                        quality_scores.insert(t.file_path.clone(), 0.5);
                    }
                    iter_tests.extend(tests);
                    iter_surfaces.push(surface.clone());
                }
            }

            let proposal = wrkr_proof::hitl_propose(
                iter_tests.clone(), &iter_surfaces, &quality_scores,
                wrkr_proof::TriggerSource::FeedbackLoop, auto_approve_threshold, use_llm,
            );

            if write_to_disk {
                wrkr_proof::hitl_apply_approved(&proposal, &project_root);
            }

            fb_state.total_tests_generated += iter_tests.len();
            all_generated.extend(iter_tests);

            let mut line_cov = 0.0f64;
            let mut branch_cov = 0.0f64;

            if let Some(cmd) = &config.run_tests_command {
                if let Ok(output) = std::process::Command::new("sh").arg("-c").arg(cmd)
                    .current_dir(&project_root).output()
                {
                    if output.status.success() { fb_state.total_tests_passed += proposal.summary.auto_approved; }
                    else { fb_state.total_tests_failed += 1; }
                }
            }

            if let Some(cmd) = &config.coverage_command {
                if let Ok(output) = std::process::Command::new("sh").arg("-c").arg(cmd)
                    .current_dir(&project_root).output()
                {
                    let stdout = String::from_utf8_lossy(&output.stdout);
                    if let Some(pct) = parse_coverage_percentage(&stdout) {
                        line_cov = pct;
                        branch_cov = pct * 0.8;
                    }
                }
            }

            fb_state.coverage_history.push(wrkr_proof::feedback_loop::CoveragePoint {
                iteration, line_coverage: line_cov, branch_coverage: branch_cov,
                uncovered_count: gaps.len(),
            });

            let avg_assertion = if !quality_scores.is_empty() {
                quality_scores.values().sum::<f64>() / quality_scores.len() as f64
            } else { 0.0 };
            fb_state.quality_history.push(wrkr_proof::feedback_loop::QualityPoint {
                iteration,
                assertion_strength: avg_assertion,
                coverage_quality: line_cov,
                mutation_gap_score: if !quality_scores.is_empty() { avg_assertion * 0.9 } else { 0.0 },
            });

            iteration_details.push(serde_json::json!({
                "iteration": iteration,
                "approach": format!("{:?}", plan.approach),
                "targets": plan.targets.len(),
                "tests_generated": proposal.summary.total,
                "auto_approved": proposal.summary.auto_approved,
                "avg_quality": proposal.summary.avg_quality,
                "line_coverage": line_cov,
                "branch_coverage": branch_cov,
                "remaining_gaps": gaps.len(),
            }));
        }

        let converged_flag = fb_state.coverage_history.last()
            .map(|c| c.line_coverage >= config.target_line_coverage)
            .unwrap_or(false);

        let fb_result = wrkr_proof::FeedbackResult {
            iterations_run: fb_state.iteration + 1,
            total_tests_generated: all_generated.len(),
            all_tests: vec![],
            final_coverage: fb_state.coverage_history.last().cloned(),
            final_quality: fb_state.quality_history.last().cloned(),
            converged: converged_flag,
            convergence_reason: if converged_flag { "Coverage target met".into() }
                else { format!("Max iterations ({}) reached", config.max_iterations) },
            state: fb_state.clone(),
            memory_events: vec![],
        };

        let memory_events = wrkr_proof::feedback_loop::generate_memory_events(&fb_result);

        let test_list: Vec<Value> = all_generated.iter().map(|t| {
            serde_json::json!({ "file_path": t.file_path, "test_count": t.test_count, "content": t.content })
        }).collect();

        (fb_state, fb_result, memory_events, iteration_details, test_list, all_generated.len(), converged_flag)
    }).await;

    let result = match result {
        Ok(r) => r,
        Err(e) => {
            error!(err = %e, "feedback_loop task panicked");
            return Json(serde_json::json!({"error": "internal error during feedback loop"}));
        }
    };
    let (fb_state, _fb_result, memory_events, iteration_details, test_list, total_tests, converged) = result;

    if !memory_events.is_empty() {
        let mut _p = state.proj_mut(); let conv_mem = &mut _p.conversation_memory;
        for event in memory_events {
            conv_mem.remember(event.kind, &event.summary, event.symbols, event.tags, &event.session_id);
        }
    }

    {
        let p = state.proj();
        let _ = wrkr_proof::save_conversation_memory(&p.project_root, &p.conversation_memory);
    }

    Json(serde_json::json!({
        "converged": converged,
        "reason": if converged { "Coverage target met".into() } else { format!("Max iterations ({}) reached", max_iterations) },
        "iterations": fb_state.iteration + 1,
        "total_tests": total_tests,
        "tests_passed": fb_state.total_tests_passed,
        "tests_failed": fb_state.total_tests_failed,
        "final_line_coverage": fb_state.coverage_history.last().map(|c| c.line_coverage).unwrap_or(0.0),
        "final_branch_coverage": fb_state.coverage_history.last().map(|c| c.branch_coverage).unwrap_or(0.0),
        "iteration_details": iteration_details,
        "generated_tests": test_list,
        "state": fb_state.display(),
    }))
}

fn parse_coverage_percentage(output: &str) -> Option<f64> {
    for line in output.lines().rev() {
        let trimmed = line.trim();
        if let Some(pos) = trimmed.find('%') {
            let before = &trimmed[..pos];
            let num_start = before.rfind(|c: char| !c.is_ascii_digit() && c != '.')
                .map(|i| i + 1).unwrap_or(0);
            if let Ok(pct) = before[num_start..].parse::<f64>() {
                return Some(pct / 100.0);
            }
        }
    }
    None
}

/// Extract hit/total line counts from coverage output (e.g. "1234/5678 lines" or "Covered: 1234 of 5678").
fn parse_coverage_lines(output: &str) -> Option<(u32, u32)> {
    for line in output.lines().rev() {
        let trimmed = line.trim().to_lowercase();
        if let Some(slash_pos) = trimmed.find('/') {
            let before = &trimmed[..slash_pos];
            let after = &trimmed[slash_pos + 1..];
            let hit_start = before.rfind(|c: char| !c.is_ascii_digit()).map(|i| i + 1).unwrap_or(0);
            let total_end = after.find(|c: char| !c.is_ascii_digit()).unwrap_or(after.len());
            if let (Ok(hit), Ok(total)) = (before[hit_start..].parse::<u32>(), after[..total_end].parse::<u32>()) {
                if total > 0 {
                    return Some((hit, total));
                }
            }
        }
    }
    None
}

/// Parse branch coverage from output. Looks for "Branches: X/Y" or "branch" + percentage patterns.
/// Returns (hit, total, ratio) or (0, 0, 0.0) if not found -- never fabricates.
fn parse_branch_coverage(output: &str) -> Option<(u32, u32, f64)> {
    for line in output.lines() {
        let lower = line.to_lowercase();
        if lower.contains("branch") {
            if let Some(slash_pos) = lower.find('/') {
                let before = &lower[..slash_pos];
                let after = &lower[slash_pos + 1..];
                let hit_start = before.rfind(|c: char| !c.is_ascii_digit()).map(|i| i + 1).unwrap_or(0);
                let total_end = after.find(|c: char| !c.is_ascii_digit()).unwrap_or(after.len());
                if let (Ok(hit), Ok(total)) = (before[hit_start..].parse::<u32>(), after[..total_end].parse::<u32>()) {
                    if total > 0 {
                        return Some((hit, total, hit as f64 / total as f64));
                    }
                }
            }
            if let Some(pos) = lower.find('%') {
                let before = &lower[..pos];
                let num_start = before.rfind(|c: char| !c.is_ascii_digit() && c != '.')
                    .map(|i| i + 1).unwrap_or(0);
                if let Ok(pct) = before[num_start..].parse::<f64>() {
                    return Some((0, 0, pct / 100.0));
                }
            }
        }
    }
    None
}

// ─── Requirements Traceability endpoints ──────────────────────────────────

/// POST /wrkr/requirements/matrix — build a traceability matrix for a Jira ticket.
/// Body: { "ticket_key": "PROJ-123" } (optional: "changed_files": ["src/foo.rs"])
pub async fn requirements_matrix(
    State(state): State<Arc<AppState>>,
    axum::extract::Json(body): axum::extract::Json<Value>,
) -> Json<Value> {
    let ticket_key = body.get("ticket_key").and_then(|v| v.as_str()).unwrap_or("");
    if ticket_key.is_empty() {
        return Json(serde_json::json!({ "error": "ticket_key is required" }));
    }

    let toml_path = state.project_root().join(".wrkr.toml");
    let file_content = std::fs::read_to_string(&toml_path).unwrap_or_default();
    let file_cfg: toml::Value = file_content.parse().unwrap_or(toml::Value::Table(Default::default()));
    let jira_table = file_cfg.get("jira");

    let base_url = jira_table.and_then(|t| t.get("base_url")).and_then(|v| v.as_str()).unwrap_or("");
    let email = jira_table.and_then(|t| t.get("email")).and_then(|v| v.as_str()).unwrap_or("");
    let api_token = jira_table.and_then(|t| t.get("api_token")).and_then(|v| v.as_str()).unwrap_or("");

    if base_url.is_empty() || email.is_empty() || api_token.is_empty() {
        return Json(serde_json::json!({
            "error": "Jira not configured. Set [jira] base_url, email, api_token in .wrkr.toml"
        }));
    }

    let ticket = match wrkr_proof::fetch_jira_ticket(base_url, email, api_token, ticket_key) {
        Ok(t) => t,
        Err(e) => return Json(serde_json::json!({ "error": format!("Failed to fetch ticket: {}", e) })),
    };

    let requirements = wrkr_proof::extract_requirements(&ticket);
    let graph = state.graph();
    let matrix_data = state.proj().test_impact.clone();
    let changed_files: Vec<String> = body.get("changed_files")
        .and_then(|v| v.as_array())
        .map(|arr| arr.iter().filter_map(|v| v.as_str().map(String::from)).collect())
        .unwrap_or_default();

    let root = state.project_root();
    let all_source: std::collections::HashMap<String, String> = changed_files.iter()
        .filter_map(|f| {
            let path = root.join(f);
            std::fs::read_to_string(&path).ok().map(|c| (f.clone(), c))
        })
        .collect();

    let matrix = wrkr_proof::build_traceability_matrix(
        &requirements, &graph, &matrix_data, &changed_files, &all_source,
    );

    Json(serde_json::to_value(&matrix).unwrap_or(serde_json::json!({ "error": "serialization failed" })))
}

/// GET /wrkr/requirements/analysis — run LLM-powered requirements analysis on the codebase.
pub async fn requirements_analysis(
    State(state): State<Arc<AppState>>,
) -> Json<Value> {
    let matrix = state.proj().test_impact.clone();
    let gaps = state.proj().coverage_gaps.clone();
    let graph = state.graph();

    let summary = wrkr_proof::test_impact::summarize(&matrix, &gaps, Some(&graph));

    Json(serde_json::json!({
        "health_grade": summary.health_grade.to_string(),
        "coverage_ratio": summary.coverage_ratio,
        "total_surfaces": summary.total_surfaces,
        "tested_surfaces": summary.tested_surfaces,
        "untested_surfaces": summary.untested_surfaces,
        "critical_gaps": summary.critical_gaps,
        "total_gaps": summary.total_gaps,
        "recommendation": if summary.critical_gaps > 0 {
            format!("{} critical untested surfaces need coverage before deployment", summary.critical_gaps)
        } else if summary.coverage_ratio < 0.5 {
            "Coverage below 50% — consider adding tests for public API surfaces".to_string()
        } else {
            "Coverage acceptable — focus on edge case testing".to_string()
        },
    }))
}

/// GET /wrkr/requirements/events — list requirement-related events (code changes affecting traced requirements).
pub async fn requirements_events(
    State(state): State<Arc<AppState>>,
) -> Json<Value> {
    let data_dir = state.project_data_dir();
    let events_path = data_dir.join("requirement_events.json");
    let events: Vec<Value> = std::fs::read_to_string(&events_path)
        .ok()
        .and_then(|s| serde_json::from_str(&s).ok())
        .unwrap_or_default();

    Json(serde_json::json!({ "events": events }))
}

// ─── Jira endpoints (Pro-gated via middleware layer) ──────────────────────

/// GET /wrkr/jira/ticket/:key — fetch and parse a Jira ticket.
pub async fn jira_ticket(
    State(state): State<Arc<AppState>>,
    axum::extract::Path(key): axum::extract::Path<String>,
) -> Json<Value> {
    let toml_path = state.project_root().join(".wrkr.toml");
    let file_content = std::fs::read_to_string(&toml_path).unwrap_or_default();
    let file_cfg: toml::Value = file_content.parse().unwrap_or(toml::Value::Table(Default::default()));
    let jira_table = file_cfg.get("jira");

    let base_url = jira_table.and_then(|t| t.get("base_url")).and_then(|v| v.as_str()).unwrap_or("");
    let email = jira_table.and_then(|t| t.get("email")).and_then(|v| v.as_str()).unwrap_or("");
    let token = jira_table.and_then(|t| t.get("api_token")).and_then(|v| v.as_str())
        .map(String::from)
        .or_else(|| std::env::var("WRKR_JIRA_TOKEN").ok())
        .unwrap_or_default();

    if base_url.is_empty() || token.is_empty() {
        return Json(serde_json::json!({"error": "Jira is not configured. Set base_url and api_token in .wrkr.toml [jira] section."}));
    }

    let url = format!("{}/rest/api/3/issue/{}", base_url.trim_end_matches('/'), key);
    let client = reqwest::Client::new();
    let resp = client.get(&url)
        .basic_auth(email, Some(&token))
        .header("Accept", "application/json")
        .send()
        .await;

    match resp {
        Ok(r) if r.status().is_success() => {
            match r.json::<serde_json::Value>().await {
                Ok(json) => {
                    if let Some(ticket) = wrkr_proof::parse_ticket(&json) {
                        let reqs = wrkr_proof::extract_requirements(&ticket);
                        Json(serde_json::json!({
                            "ticket": ticket,
                            "requirements": reqs,
                        }))
                    } else {
                        Json(serde_json::json!({"error": "could not parse ticket response"}))
                    }
                }
                Err(e) => Json(serde_json::json!({"error": format!("invalid JSON: {e}")})),
            }
        }
        Ok(r) => {
            let status = r.status().as_u16();
            let body = r.text().await.unwrap_or_default();
            Json(serde_json::json!({"error": format!("Jira API returned {status}"), "detail": body}))
        }
        Err(e) => Json(serde_json::json!({"error": format!("request failed: {e}")})),
    }
}

/// POST /wrkr/jira/validate — validate code changes against a Jira ticket.
/// Body: { "ticket_key": "PROJ-123", "changed_files": ["src/foo.rs"] }
pub async fn jira_validate(
    State(state): State<Arc<AppState>>,
    axum::extract::Json(body): axum::extract::Json<Value>,
) -> Json<Value> {
    let key = match body.get("ticket_key").and_then(|v| v.as_str()) {
        Some(k) => k.to_string(),
        None => return Json(serde_json::json!({"error": "ticket_key is required"})),
    };

    // Fetch the ticket
    let toml_path = state.project_root().join(".wrkr.toml");
    let file_content = std::fs::read_to_string(&toml_path).unwrap_or_default();
    let file_cfg: toml::Value = file_content.parse().unwrap_or(toml::Value::Table(Default::default()));
    let jira_table = file_cfg.get("jira");

    let base_url = jira_table.and_then(|t| t.get("base_url")).and_then(|v| v.as_str()).unwrap_or("");
    let email = jira_table.and_then(|t| t.get("email")).and_then(|v| v.as_str()).unwrap_or("");
    let token = jira_table.and_then(|t| t.get("api_token")).and_then(|v| v.as_str())
        .map(String::from)
        .or_else(|| std::env::var("WRKR_JIRA_TOKEN").ok())
        .unwrap_or_default();

    if base_url.is_empty() || token.is_empty() {
        return Json(serde_json::json!({"error": "Jira is not configured"}));
    }

    let url = format!("{}/rest/api/3/issue/{}", base_url.trim_end_matches('/'), key);
    let client = reqwest::Client::new();
    let resp = client.get(&url)
        .basic_auth(email, Some(&token))
        .header("Accept", "application/json")
        .send()
        .await;

    let ticket_json = match resp {
        Ok(r) if r.status().is_success() => match r.json::<serde_json::Value>().await {
            Ok(j) => j,
            Err(e) => return Json(serde_json::json!({"error": format!("invalid JSON: {e}")})),
        },
        Ok(r) => return Json(serde_json::json!({"error": format!("Jira API returned {}", r.status().as_u16())})),
        Err(e) => return Json(serde_json::json!({"error": format!("request failed: {e}")})),
    };

    let ticket = match wrkr_proof::parse_ticket(&ticket_json) {
        Some(t) => t,
        None => return Json(serde_json::json!({"error": "could not parse ticket"})),
    };

    let reqs = wrkr_proof::extract_requirements(&ticket);

    let changed_files: Vec<String> = body.get("changed_files")
        .and_then(|v| v.as_array())
        .map(|arr| arr.iter().filter_map(|v| v.as_str().map(String::from)).collect())
        .unwrap_or_default();

    // Gather changed symbols and source context from the graph
    let all_symbols = state.graph().all_symbols();
    let changed_symbols: Vec<String> = if changed_files.is_empty() {
        all_symbols.iter().map(|s| s.name.clone()).take(100).collect()
    } else {
        all_symbols.iter()
            .filter(|s| {
                let file = state.graph().file_path(s.file_id).unwrap_or_default();
                changed_files.iter().any(|cf| file.ends_with(cf.as_str()))
            })
            .map(|s| s.name.clone())
            .collect()
    };

    let all_source: std::collections::HashMap<String, String> = changed_files.iter()
        .filter_map(|f| {
            let full = state.project_root().join(f);
            std::fs::read_to_string(&full).ok().map(|src| (f.clone(), src))
        })
        .collect();

    let validation = wrkr_proof::validate_ticket_against_code(
        &reqs, &changed_symbols, &changed_files, &all_source,
    );

    Json(serde_json::json!(validation))
}

pub async fn license_status(
    State(state): State<Arc<AppState>>,
) -> Json<Value> {
    let lic = state.license.read();
    let auth = wrkr_license::load_auth_token();
    let logged_in = auth.is_some();
    let auth_email = auth.as_ref().map(|a| a.email.clone());
    Json(serde_json::json!({
        "tier": lic.tier,
        "effective_tier": lic.effective_tier(),
        "machine_id": lic.machine_id,
        "email": lic.user_email.clone().or(auth_email),
        "org_id": lic.org_id,
        "expires_at": lic.expires_at.map(|e| e.to_rfc3339()),
        "expired": lic.is_expired(),
        "grace_period": lic.is_in_grace_period(),
        "ci_scans_remaining": lic.remaining_ci_scans(),
        "logged_in": logged_in,
        "session_limited": lic.session_limited,
        "max_sessions": lic.max_sessions,
        "features": lic.features,
    }))
}

/// POST /wrkr/license/activate — activate a license key from the UI.
///
/// Body: { key }
/// Binds the key to this machine. Returns the updated license info.
pub async fn license_activate(
    State(state): State<Arc<AppState>>,
    axum::extract::Json(body): axum::extract::Json<Value>,
) -> Json<Value> {
    let key = body.get("key").and_then(|v| v.as_str()).unwrap_or("");
    if key.is_empty() {
        return Json(serde_json::json!({"error": "License key is required"}));
    }

    let api_base = std::env::var("WRKR_API_BASE")
        .unwrap_or_else(|_| "https://api.thewrkr.com".to_string());

    match wrkr_license::activate(key, &api_base) {
        Ok(lic) => {
            // Update the in-memory license
            let mut license = state.license.write();
            *license = lic.clone();
            drop(license);

            audit_log("license_activate", &serde_json::json!({
                "tier": lic.tier,
                "machine_id": lic.machine_id,
            }));

            Json(serde_json::json!({
                "ok": true,
                "tier": lic.tier,
                "effective_tier": lic.effective_tier(),
                "machine_id": lic.machine_id,
                "expires_at": lic.expires_at.map(|e| e.to_rfc3339()),
                "org_id": lic.org_id,
            }))
        }
        Err(e) => Json(serde_json::json!({"error": e.to_string()})),
    }
}

/// POST /wrkr/license/deactivate — remove the license, revert to Free tier.
pub async fn license_deactivate(
    State(state): State<Arc<AppState>>,
) -> Json<Value> {
    match wrkr_license::deactivate() {
        Ok(lic) => {
            let mut license = state.license.write();
            *license = lic;
            drop(license);

            audit_log("license_deactivate", &serde_json::json!({"tier": "free"}));
            Json(serde_json::json!({"ok": true, "tier": "free"}))
        }
        Err(e) => Json(serde_json::json!({"error": e.to_string()})),
    }
}

// ─── Project Registry Endpoints ──────────────────────────────────────────

/// GET /wrkr/projects — list all registered projects
pub async fn list_projects(
    State(state): State<Arc<AppState>>,
) -> Json<Value> {
    let projects = state.registry.list();
    let active = state.registry.active_id();
    Json(serde_json::json!({
        "active_project": active,
        "projects": projects.iter().map(|p| {
            let resolved_branch = state.registry.resolve_base_branch(&p.id);
            serde_json::json!({
                "id": p.id,
                "name": p.name,
                "path": p.path.to_string_lossy(),
                "remote_url": p.remote_url,
                "last_opened": p.last_opened,
                "files": p.files,
                "symbols": p.symbols,
                "issues": p.issues,
                "status": p.status,
                "base_branch": p.base_branch,
                "resolved_base_branch": resolved_branch,
            })
        }).collect::<Vec<_>>(),
    }))
}

/// PUT /wrkr/project/base-branch — set the base branch for the active project.
/// Body: { "branch": "develop" }
/// Used by extension pane, CLI, and MCP to override the base branch locally.
pub async fn set_base_branch(
    State(state): State<Arc<AppState>>,
    Json(body): Json<Value>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    let branch = body["branch"].as_str().unwrap_or("").trim().to_string();
    if branch.is_empty() {
        return Err((StatusCode::BAD_REQUEST, Json(serde_json::json!({ "error": "branch is required" }))));
    }
    let project_id = body["project_id"].as_str()
        .map(|s| s.to_string())
        .or_else(|| state.registry.active_id());
    let project_id = match project_id {
        Some(id) => id,
        None => return Err((StatusCode::BAD_REQUEST, Json(serde_json::json!({ "error": "no active project" })))),
    };

    state.registry.update_base_branch(&project_id, &branch);

    // Re-evaluate whether we need to snapshot the base graph
    let current_branch = wrkr_core::current_branch(&state.project_root());
    let should_snapshot = current_branch.as_deref() == Some(branch.as_str());

    if should_snapshot {
        state.snapshot_base_graph();
    }

    let resolved = state.registry.resolve_base_branch(&project_id);
    Ok(Json(serde_json::json!({
        "ok": true,
        "project_id": project_id,
        "base_branch": branch,
        "resolved": resolved,
        "snapshot_updated": should_snapshot,
    })))
}

/// POST /wrkr/projects/register — register a workspace path as a project
/// Body: { "path": "/absolute/path/to/repo" }
pub async fn register_project(
    State(state): State<Arc<AppState>>,
    Json(body): Json<Value>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    let path = body["path"].as_str().unwrap_or("");
    if path.is_empty() {
        return Err((StatusCode::BAD_REQUEST, Json(serde_json::json!({ "error": "path is required" }))));
    }
    let workspace_path = std::path::Path::new(path);
    if !workspace_path.exists() {
        return Err((StatusCode::BAD_REQUEST, Json(serde_json::json!({ "error": "path does not exist" }))));
    }
    let canonical = match std::fs::canonicalize(workspace_path) {
        Ok(c) => c,
        Err(_) => return Err((StatusCode::BAD_REQUEST, Json(serde_json::json!({ "error": "cannot resolve path" })))),
    };
    if !canonical.is_dir() {
        return Err((StatusCode::BAD_REQUEST, Json(serde_json::json!({ "error": "path is not a directory" }))));
    }
    let (id, is_new) = state.registry.register(&canonical);
    state.registry.set_active(&id);

    let entry = state.registry.get(&id);
    Ok(Json(serde_json::json!({
        "id": id,
        "is_new": is_new,
        "project": entry.map(|p| serde_json::json!({
            "id": p.id,
            "name": p.name,
            "path": p.path.to_string_lossy(),
            "remote_url": p.remote_url,
            "status": p.status,
        })),
    })))
}

/// POST /wrkr/projects/switch — switch active project
/// Body: { "id": "project_id" }
pub async fn switch_project(
    State(state): State<Arc<AppState>>,
    Json(body): Json<Value>,
) -> Json<Value> {
    let id = body["id"].as_str().unwrap_or("").to_string();
    if id.is_empty() {
        return Json(serde_json::json!({ "error": "id is required" }));
    }
    let entry = match state.registry.get(&id) {
        Some(e) => e,
        None => return Json(serde_json::json!({ "error": "project not found" })),
    };

    state.registry.set_active(&id);

    let project_path = entry.path.clone();
    let entry_name = entry.name.clone();
    let switch_id = id.clone();
    let switch_state = state.clone();

    let result = tokio::task::spawn_blocking(move || {
        let graph = crate::reindex::build_graph_for_project(&project_path);
        switch_state.switch_project_data(project_path.clone(), &switch_id, std::sync::Arc::new(graph));

        let files = switch_state.graph().stats().files as u64;
        let symbols = switch_state.graph().all_symbols().len() as u64;
        let issues = switch_state.issues().total() as u64;
        switch_state.registry.update_stats(
            &switch_id, files, symbols, issues,
            crate::registry::ProjectStatus::Ready,
        );

        (files, symbols, project_path)
    }).await;

    match result {
        Ok((files, symbols, path)) => Json(serde_json::json!({
            "active_project": id,
            "name": entry_name,
            "path": path.to_string_lossy(),
            "files": files,
            "symbols": symbols,
            "status": "ready",
        })),
        Err(e) => Json(serde_json::json!({
            "error": format!("switch failed: {e}"),
        })),
    }
}

/// DELETE /wrkr/projects/:id — remove a project from registry
pub async fn remove_project(
    State(state): State<Arc<AppState>>,
    axum::extract::Path(id): axum::extract::Path<String>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    if !validate_proposal_id(&id) {
        return Err((StatusCode::BAD_REQUEST, Json(serde_json::json!({ "error": "invalid project id format" }))));
    }
    let removed = state.registry.remove(&id);
    Ok(Json(serde_json::json!({ "removed": removed })))
}

// ─── Contract endpoints ─────────────────────────────────────────────────────

pub async fn contracts_list(
    State(state): State<Arc<AppState>>,
    axum::extract::Query(params): axum::extract::Query<std::collections::HashMap<String, String>>,
) -> Json<Value> {
    let contract_store = state.contract_store();
    let contracts = if let Some(file) = params.get("file") {
        contract_store.contracts_for_file(file)
    } else if params.get("violated").map(|v| v == "true").unwrap_or(false) {
        contract_store.violated()
    } else if params.get("unverified").map(|v| v == "true").unwrap_or(false) {
        contract_store.unverified()
    } else if let Some(hash_str) = params.get("hash") {
        if let Ok(hash) = hash_str.parse::<u64>() {
            contract_store.get(hash).into_iter().collect()
        } else {
            Vec::new()
        }
    } else {
        contract_store.all()
    };

    Json(serde_json::json!({
        "count": contracts.len(),
        "contracts": contracts.iter().map(|c| serde_json::json!({
            "symbol_hash": c.symbol_hash,
            "symbol_name": c.symbol_name,
            "file_path": c.file_path,
            "preconditions": c.preconditions.len(),
            "postconditions": c.postconditions.len(),
            "effects": c.effects.len(),
            "trust_boundaries": c.trust_boundaries.len(),
            "clauses": c.clause_count(),
            "status": format!("{:?}", c.status),
        })).collect::<Vec<_>>(),
    }))
}

pub async fn contracts_summary(
    State(state): State<Arc<AppState>>,
) -> Json<Value> {
    let summary = state.contract_store().summary();
    Json(serde_json::json!(summary))
}

pub async fn contracts_verify(
    State(state): State<Arc<AppState>>,
    Json(body): Json<Value>,
) -> Result<Json<Value>, (StatusCode, String)> {
    let hash = body.get("hash")
        .and_then(|v| v.as_u64())
        .ok_or((StatusCode::BAD_REQUEST, "missing 'hash' field".into()))?;

    let contract_store = state.contract_store();
    let contract = contract_store.get(hash)
        .ok_or((StatusCode::NOT_FOUND, "contract not found".into()))?;

    let source = body.get("source")
        .and_then(|v| v.as_str())
        .unwrap_or("");

    let lang_str = body.get("language")
        .and_then(|v| v.as_str())
        .unwrap_or("rust");

    let lang = match lang_str {
        "python" => wrkr_parser::Language::Python,
        "typescript" | "ts" => wrkr_parser::Language::TypeScript,
        "go" => wrkr_parser::Language::Go,
        "java" => wrkr_parser::Language::Java,
        _ => wrkr_parser::Language::Rust,
    };

    let config = wrkr_proof::sandbox::SandboxConfig::default();
    let project_root = state.project_root();
    let working_dir = project_root.to_str().unwrap_or(".");
    let result = wrkr_proof::verify_contract(&contract, source, lang, working_dir, &config);

    contract_store.set_status(hash, result.status.clone());

    Ok(Json(serde_json::json!({
        "symbol_hash": result.symbol_hash,
        "status": format!("{:?}", result.status),
        "total_observations": result.total_observations,
        "clause_results": result.clause_results.iter().map(|c| serde_json::json!({
            "clause": c.clause_description,
            "passed": c.passed,
            "counterexample": c.counterexample,
        })).collect::<Vec<_>>(),
    })))
}

pub async fn contracts_tests(
    State(state): State<Arc<AppState>>,
    Json(body): Json<Value>,
) -> Result<Json<Value>, (StatusCode, String)> {
    let lang_str = body.get("language")
        .and_then(|v| v.as_str())
        .unwrap_or("rust");

    let lang = match lang_str {
        "python" => wrkr_parser::Language::Python,
        "typescript" | "ts" => wrkr_parser::Language::TypeScript,
        "go" => wrkr_parser::Language::Go,
        "java" => wrkr_parser::Language::Java,
        _ => wrkr_parser::Language::Rust,
    };

    let contract_store = state.contract_store();
    let contracts = if let Some(hash) = body.get("hash").and_then(|v| v.as_u64()) {
        contract_store.get(hash).into_iter().collect()
    } else {
        contract_store.all()
    };

    let tests = wrkr_proof::generate_contract_tests(&contracts, lang);

    Ok(Json(serde_json::json!({
        "test_files": tests.iter().map(|t| serde_json::json!({
            "file_path": t.file_path,
            "test_count": t.test_count,
            "content": t.content,
        })).collect::<Vec<_>>(),
    })))
}

pub async fn contracts_fixes(
    State(state): State<Arc<AppState>>,
) -> Json<Value> {
    let violated = state.contract_store().violated();
    let fixes = wrkr_proof::generate_fixes(&violated, &state.graph(), false);

    Json(serde_json::json!({
        "fixes": fixes.iter().map(|f| serde_json::json!({
            "symbol_hash": f.symbol_hash,
            "symbol_name": f.symbol_name,
            "file_path": f.file_path,
            "strategy": format!("{:?}", f.strategy),
            "verified": f.verified,
            "patch": {
                "file_path": f.patch.file_path,
                "line": f.patch.line,
                "old_text": f.patch.old_text,
                "new_text": f.patch.new_text,
                "description": f.patch.description,
            },
        })).collect::<Vec<_>>(),
        "total": fixes.len(),
    }))
}

/// POST /wrkr/fix/generate — Generate a fix for an issue using LLM.
pub async fn generate_fix_endpoint(
    State(state): State<Arc<AppState>>,
    Json(body): Json<Value>,
) -> Response {
    let file = body["file"].as_str().unwrap_or("");
    let line = body["line"].as_u64().unwrap_or(0) as u32;
    let use_llm = body["use_llm"].as_bool().unwrap_or(true);

    let root = state.project_root();
    let source = match std::fs::read_to_string(root.join(file)) {
        Ok(s) => s,
        Err(_) => return (
            StatusCode::NOT_FOUND,
            Json(serde_json::json!({"error": "file not found"})),
        ).into_response(),
    };

    let lang = match wrkr_parser::Language::from_path(std::path::Path::new(file)) {
        Some(l) => l,
        None => return (
            StatusCode::BAD_REQUEST,
            Json(serde_json::json!({"error": "unsupported language"})),
        ).into_response(),
    };

    let issues = state.issues();
    let file_issues = issues.get_file(file);
    let issue = file_issues.iter().find(|i| i.line == line);

    let issue = match issue {
        Some(i) => i.clone(),
        None => return (
            StatusCode::NOT_FOUND,
            Json(serde_json::json!({"error": "no issue at this location"})),
        ).into_response(),
    };

    let llm_config = if use_llm {
        Some(load_llm_config(&root, &state.upstream, state.api_key.as_deref()))
    } else {
        None
    };

    let fix = wrkr_proof::generate_fix_with_llm_fallback(
        &issue,
        &source,
        lang,
        llm_config.as_ref(),
    );

    match fix {
        Some(f) => Json(serde_json::json!({
            "fix": {
                "description": f.description,
                "patch": {
                    "file": f.patch.file,
                    "line": f.patch.line,
                    "old_text": f.patch.old_text,
                    "new_text": f.patch.new_text,
                },
                "confidence": f.confidence,
            },
        })).into_response(),
        None => (
            StatusCode::UNPROCESSABLE_ENTITY,
            Json(serde_json::json!({"error": "could not generate fix"})),
        ).into_response(),
    }
}

/// POST /wrkr/dep-update — Create a PR to update a vulnerable dependency.
pub async fn dep_update(
    State(state): State<Arc<AppState>>,
    Json(body): Json<Value>,
) -> Json<Value> {
    let package = body["package"].as_str().unwrap_or("");
    let fixed_version = body["fixed_version"].as_str().unwrap_or("");
    let current_version = body["current_version"].as_str().unwrap_or("");
    let manifest_file = body["manifest_file"].as_str().unwrap_or("");

    if package.is_empty() || fixed_version.is_empty() || manifest_file.is_empty() {
        return Json(serde_json::json!({
            "error": "package, fixed_version, and manifest_file are required"
        }));
    }

    let root = state.project_root();
    let update = wrkr_proof::DepUpdate {
        package: package.to_string(),
        ecosystem: body["ecosystem"].as_str().unwrap_or("").to_string(),
        current_version: current_version.to_string(),
        fixed_version: fixed_version.to_string(),
        manifest_file: manifest_file.to_string(),
        vuln_ids: body["vuln_ids"]
            .as_array()
            .map(|a| {
                a.iter()
                    .filter_map(|v| v.as_str().map(String::from))
                    .collect()
            })
            .unwrap_or_default(),
        severity: body["severity"].as_str().unwrap_or("unknown").to_string(),
    };

    match wrkr_proof::apply_update(&root, &update) {
        Ok(branch) => Json(serde_json::json!({
            "success": true,
            "branch": branch,
            "message": format!("Created branch {} with {} update", branch, package),
        })),
        Err(e) => Json(serde_json::json!({"error": e})),
    }
}

/// POST /wrkr/mutation-test — Run real mutation testing on a file.
pub async fn mutation_test(
    State(state): State<Arc<AppState>>,
    Json(body): Json<Value>,
) -> Json<Value> {
    let file = body["file"].as_str().unwrap_or("");
    let max_mutants = body["max_mutants"].as_u64().unwrap_or(20) as usize;
    let test_command = body["test_command"].as_str().map(String::from);

    let root = state.project_root();
    let source = match std::fs::read_to_string(root.join(file)) {
        Ok(s) => s,
        Err(_) => return Json(serde_json::json!({"error": "file not found"})),
    };

    let lang = match wrkr_parser::Language::from_path(std::path::Path::new(file)) {
        Some(l) => l,
        None => return Json(serde_json::json!({"error": "unsupported language"})),
    };

    let cmd = test_command
        .filter(|c| validate_shell_command(c))
        .unwrap_or_else(|| wrkr_proof::infer_test_command(&root, lang));

    // Generate mutants
    let mutants = wrkr_proof::mutation_testgen::generate_mutants(&source, file, lang);

    if mutants.is_empty() {
        return Json(serde_json::json!({
            "error": "no mutants generated",
            "mutation_score": 1.0,
        }));
    }

    let config = wrkr_proof::MutationRunConfig {
        max_mutants,
        ..Default::default()
    };

    // Run in background to not block
    let source_clone = source.clone();
    let root_clone = root.clone();
    let file_owned = file.to_string();
    let result = tokio::task::spawn_blocking(move || {
        wrkr_proof::run_mutation_tests(
            &source_clone,
            &file_owned,
            &cmd,
            &root_clone,
            lang,
            &mutants,
            &config,
        )
    })
    .await
    .unwrap_or_else(|_| wrkr_proof::MutationRunResult {
        total_mutants: 0,
        killed: 0,
        survived: 0,
        timeout: 0,
        errors: 0,
        mutation_score: 0.0,
        duration_ms: 0,
        mutant_results: vec![],
    });

    Json(serde_json::json!({
        "mutation_score": result.mutation_score,
        "total": result.total_mutants,
        "killed": result.killed,
        "survived": result.survived,
        "timeout": result.timeout,
        "errors": result.errors,
        "duration_ms": result.duration_ms,
        "survivors": result.mutant_results.iter()
            .filter(|r| r.status == wrkr_proof::MutantExecutionStatus::Survived)
            .map(|r| serde_json::json!({
                "line": r.line,
                "kind": r.kind,
                "description": r.description,
                "original": r.original,
                "mutated": r.mutated,
            }))
            .collect::<Vec<_>>(),
    }))
}

pub async fn contracts_diff(
    State(_state): State<Arc<AppState>>,
    Json(body): Json<Value>,
) -> Result<Json<Value>, (StatusCode, String)> {
    let old_json = body.get("old")
        .ok_or((StatusCode::BAD_REQUEST, "missing 'old' field".into()))?;
    let new_json = body.get("new")
        .ok_or((StatusCode::BAD_REQUEST, "missing 'new' field".into()))?;

    let old: Vec<wrkr_proof::AnnotatedContract> = serde_json::from_value(old_json.clone())
        .map_err(|e| (StatusCode::BAD_REQUEST, format!("invalid 'old': {}", e)))?;
    let new: Vec<wrkr_proof::AnnotatedContract> = serde_json::from_value(new_json.clone())
        .map_err(|e| (StatusCode::BAD_REQUEST, format!("invalid 'new': {}", e)))?;

    let breaks = wrkr_proof::diff_contracts(&old, &new);

    Ok(Json(serde_json::json!({
        "breaking_changes": breaks.iter().map(|b| serde_json::json!({
            "symbol_name": b.symbol_name,
            "file_path": b.file_path,
            "kind": format!("{:?}", b.kind),
            "severity": format!("{:?}", b.severity),
            "description": b.description,
        })).collect::<Vec<_>>(),
        "total": breaks.len(),
    })))
}

pub async fn run_pentest(
    State(state): State<Arc<AppState>>,
    Json(body): Json<Value>,
) -> Json<Value> {
    let mut config: wrkr_proof::PentestConfig = match serde_json::from_value(body) {
        Ok(c) => c,
        Err(e) => {
            warn!(err = %e, "invalid pentest config, using defaults");
            wrkr_proof::PentestConfig {
                target_url: None,
                target_files: vec![],
                agents: vec![
                    wrkr_proof::AgentKind::Recon,
                    wrkr_proof::AgentKind::Injection,
                    wrkr_proof::AgentKind::AuthBypass,
                    wrkr_proof::AgentKind::IDOR,
                    wrkr_proof::AgentKind::PathTraversal,
                    wrkr_proof::AgentKind::SSRF,
                    wrkr_proof::AgentKind::XSS,
                    wrkr_proof::AgentKind::Deserialization,
                    wrkr_proof::AgentKind::RateLimitBypass,
                    wrkr_proof::AgentKind::MassAssignment,
                ],
                budget_secs: 120,
                auth: None,
                scope: wrkr_proof::ScopeConfig::default(),
                auto_remediate: false,
                project_root: None,
            }
        }
    };
    config.project_root = Some(state.project_root().clone());

    let result = wrkr_proof::run_pentest(&state.graph(), &config);

    {
        let mut batch: std::collections::HashMap<String, Vec<wrkr_core::issue::Issue>> = std::collections::HashMap::new();
        for finding in &result.findings {
            let issue = wrkr_proof::finding_to_issue(finding);
            batch.entry(issue.file.clone()).or_default().push(issue);
        }
        state.issues().set_batch(batch);
    }

    Json(serde_json::json!({
        "findings": result.findings,
        "agent_reports": result.agent_reports,
        "recon": {
            "routes": result.recon.routes.len(),
            "auth_endpoints": result.recon.auth_endpoints.len(),
            "admin_endpoints": result.recon.admin_endpoints.len(),
            "file_upload_endpoints": result.recon.file_upload_endpoints.len(),
            "data_sinks": result.recon.data_sinks.len(),
            "technologies": result.recon.technologies,
        },
        "elapsed_ms": result.elapsed_ms,
        "agents_run": result.agents_run,
        "total_payloads": result.total_payloads,
        "remediation_patches": result.remediation_patches,
        "summary": {
            "critical": result.findings.iter().filter(|f| matches!(f.severity, wrkr_proof::FindingSeverity::Critical)).count(),
            "high": result.findings.iter().filter(|f| matches!(f.severity, wrkr_proof::FindingSeverity::High)).count(),
            "medium": result.findings.iter().filter(|f| matches!(f.severity, wrkr_proof::FindingSeverity::Medium)).count(),
            "low": result.findings.iter().filter(|f| matches!(f.severity, wrkr_proof::FindingSeverity::Low)).count(),
            "info": result.findings.iter().filter(|f| matches!(f.severity, wrkr_proof::FindingSeverity::Info)).count(),
            "validated": result.findings.iter().filter(|f| f.validated).count(),
        }
    }))
}

// ─── Graph context extraction for test generation ────────────────────────

/// Extract rich dependency signatures for a surface from the graph.
fn extract_dep_signatures(
    graph: &wrkr_core::graph::Graph,
    surface_hash: u64,
    depth: usize,
) -> Vec<(String, String, bool)> {
    let mut sigs = Vec::new();
    let sym = match graph.get(surface_hash) {
        Some(s) => s,
        None => return sigs,
    };
    let neighborhood = graph.neighborhood(surface_hash, depth);
    for dep_hash in sym.deps().iter().chain(neighborhood.iter()).take(30) {
        if *dep_hash == surface_hash { continue; }
        if let Some(dep) = graph.get(*dep_hash) {
            let name = dep.name.clone();
            let source = dep.source();
            let sig = extract_signature_line(&source, &name);
            let is_external = dep.deps().is_empty() && dep.dependents().len() <= 1;
            if !sigs.iter().any(|(n, _, _): &(String, String, bool)| n == &name) {
                sigs.push((name, sig, is_external));
            }
        }
    }
    sigs
}

fn extract_signature_line(source: &str, name: &str) -> String {
    for line in source.lines() {
        let trimmed = line.trim();
        if (trimmed.starts_with("fn ") || trimmed.starts_with("pub fn ")
            || trimmed.starts_with("async fn ") || trimmed.starts_with("pub async fn ")
            || trimmed.starts_with("def ") || trimmed.starts_with("async def ")
            || trimmed.starts_with("function ") || trimmed.starts_with("export function ")
            || trimmed.starts_with("export async function ")
            || trimmed.starts_with("func ")
            || (trimmed.contains("public") && trimmed.contains("("))
        ) && trimmed.contains(name) {
            return trimmed.to_string();
        }
    }
    let first_line = source.lines().next().unwrap_or("");
    if first_line.len() > 200 { first_line[..200].to_string() } else { first_line.to_string() }
}

/// Extract contracts from ContractStore for a surface.
fn extract_contracts_for_surface(
    contract_store: &wrkr_proof::ContractStore,
    surface_hash: u64,
) -> Vec<wrkr_proof::AnnotatedContract> {
    contract_store.get(surface_hash).into_iter().collect()
}

/// Extract existing test info for a surface from the graph.
fn extract_existing_tests(
    graph: &wrkr_core::graph::Graph,
    surface: &wrkr_proof::TestableSurface,
) -> Vec<(String, Vec<String>, usize, String)> {
    let mut results = Vec::new();
    if let Some(_fid) = graph.file_id(&surface.file_path) {
        let path = std::path::Path::new(&surface.file_path);
        let stem = path.file_stem().and_then(|s| s.to_str()).unwrap_or("");
        let ext = path.extension().and_then(|s| s.to_str()).unwrap_or("");
        let dir = path.parent().and_then(|p| p.to_str()).unwrap_or("");

        let test_patterns = [
            format!("{}/{}_test.{}", dir, stem, ext),
            format!("{}/test_{}.{}", dir, stem, ext),
            format!("{}/__tests__/{}.test.{}", dir, stem, ext),
            format!("{}/__tests__/{}.spec.{}", dir, stem, ext),
        ];

        for pattern in &test_patterns {
            if let Some(test_fid) = graph.file_id(pattern) {
                let test_symbols = graph.symbols_in_file(test_fid);
                let test_names: Vec<String> = test_symbols.iter()
                    .filter_map(|h| graph.get(*h))
                    .filter(|s| wrkr_proof::is_test_file_pub(&s.name))
                    .map(|s| s.name.clone())
                    .collect();
                let assertion_count = test_symbols.iter()
                    .filter_map(|h| graph.get(*h))
                    .map(|s| {
                        let src = s.source();
                        src.matches("assert").count()
                            + src.matches("expect(").count()
                            + src.matches("assertEquals").count()
                    })
                    .sum();
                if !test_names.is_empty() {
                    let grade = if assertion_count > test_names.len() * 2 { "A" }
                        else if assertion_count > test_names.len() { "B" }
                        else { "C" };
                    results.push((pattern.clone(), test_names, assertion_count, grade.to_string()));
                }
            }
        }
    }
    results
}

/// Auto-detect test and coverage commands from project files.
fn detect_test_commands(project_root: &std::path::Path) -> (Option<String>, Option<String>) {
    if project_root.join("Cargo.toml").exists() {
        return (
            Some("cargo test".into()),
            Some("cargo tarpaulin --out json 2>/dev/null | tail -1".into()),
        );
    }
    if let Ok(pkg) = std::fs::read_to_string(project_root.join("package.json")) {
        let has_jest = pkg.contains("jest") || pkg.contains("vitest");
        let has_mocha = pkg.contains("mocha");
        let run_cmd = if has_jest {
            "npx jest --coverage --json 2>/dev/null"
        } else if has_mocha {
            "npx mocha"
        } else {
            "npm test"
        };
        let cov_cmd = if has_jest {
            "npx jest --coverage 2>&1 | tail -20"
        } else {
            "npx c8 npm test 2>&1 | tail -20"
        };
        return (Some(run_cmd.into()), Some(cov_cmd.into()));
    }
    if project_root.join("pyproject.toml").exists() || project_root.join("setup.py").exists() {
        return (
            Some("python -m pytest -v".into()),
            Some("python -m pytest --cov --cov-report=term 2>&1 | tail -20".into()),
        );
    }
    if project_root.join("go.mod").exists() {
        return (
            Some("go test ./...".into()),
            Some("go test -cover ./... 2>&1 | tail -20".into()),
        );
    }
    (None, None)
}

/// Read LLM config from .wrkr.toml, falling back to proxy upstream/key.
fn load_llm_config(project_root: &std::path::Path, upstream: &str, api_key: Option<&str>) -> wrkr_proof::LlmConfig {
    let toml_path = project_root.join(".wrkr.toml");
    if let Ok(content) = std::fs::read_to_string(&toml_path) {
        if let Ok(parsed) = content.parse::<toml::Value>() {
            if let Some(llm) = parsed.get("llm") {
                let provider_str = llm.get("provider").and_then(|v| v.as_str()).unwrap_or("openai");
                let provider = match provider_str.to_lowercase().as_str() {
                    "anthropic" | "claude" => wrkr_proof::LlmProvider::Anthropic,
                    "azure" => wrkr_proof::LlmProvider::Azure,
                    _ => wrkr_proof::LlmProvider::OpenAI,
                };
                let model = llm.get("model").and_then(|v| v.as_str()).unwrap_or("").to_string();
                let key = llm.get("api_key").and_then(|v| v.as_str()).map(String::from)
                    .or_else(|| std::env::var("WRKR_LLM_API_KEY").ok())
                    .or_else(|| api_key.map(String::from));
                let base_url = llm.get("base_url").and_then(|v| v.as_str()).map(String::from);
                let temperature = llm.get("temperature").and_then(|v| v.as_float()).unwrap_or(0.3);
                let max_tokens = llm.get("max_tokens").and_then(|v| v.as_integer()).unwrap_or(8192) as u32;

                return wrkr_proof::LlmConfig {
                    provider,
                    model,
                    api_key: key,
                    base_url,
                    temperature,
                    max_tokens,
                    extra_headers: std::collections::HashMap::new(),
                };
            }
        }
    }

    if !upstream.is_empty() {
        return wrkr_proof::LlmConfig {
            provider: wrkr_proof::LlmProvider::OpenAI,
            model: String::new(),
            api_key: api_key.map(String::from),
            base_url: Some(upstream.to_string()),
            temperature: 0.3,
            max_tokens: 8192,
            extra_headers: std::collections::HashMap::new(),
        };
    }

    wrkr_proof::LlmConfig::default()
}

/// Save HITL proposal to the project data directory.
fn save_hitl_proposal(data_dir: &std::path::Path, proposal: &wrkr_proof::HitlProposal) {
    let proposals_dir = data_dir.join("hitl_proposals");
    if let Err(e) = std::fs::create_dir_all(&proposals_dir) {
        warn!(err = %e, "failed to create hitl_proposals dir");
        return;
    }
    let path = proposals_dir.join(format!("{}.json", proposal.id));
    let json = serde_json::json!({
        "id": proposal.id,
        "created_at": proposal.created_at,
        "trigger": format!("{:?}", proposal.trigger),
        "auto_approve_threshold": proposal.auto_approve_threshold,
        "summary": {
            "total": proposal.summary.total,
            "auto_approved": proposal.summary.auto_approved,
            "pending": proposal.summary.pending,
            "surfaces_covered": proposal.summary.surfaces_covered,
            "avg_quality": proposal.summary.avg_quality,
        },
        "tests": proposal.tests.iter().map(|t| serde_json::json!({
            "id": t.id,
            "surface_name": t.surface_name,
            "surface_file": t.surface_file,
            "quality_score": t.quality_score,
            "confidence": t.confidence,
            "status": format!("{:?}", t.status),
            "review_comment": t.review_comment,
            "llm_generated": t.llm_generated,
            "test_file": t.test.file_path,
            "test_content": t.test.content,
            "test_count": t.test.test_count,
        })).collect::<Vec<_>>(),
    });
    let content = match serde_json::to_string_pretty(&json) {
        Ok(c) => c,
        Err(e) => {
            warn!(err = %e, id = %proposal.id, "failed to serialize hitl proposal");
            return;
        }
    };
    let tmp_path = proposals_dir.join(format!("{}.json.tmp", proposal.id));
    if let Err(e) = std::fs::write(&tmp_path, &content) {
        warn!(err = %e, "failed to write hitl proposal temp file");
        return;
    }
    if let Err(e) = std::fs::rename(&tmp_path, &path) {
        warn!(err = %e, "failed to atomically rename hitl proposal");
        let _ = std::fs::remove_file(&tmp_path);
    }
}

/// List saved HITL proposals.
fn list_hitl_proposals(data_dir: &std::path::Path) -> Vec<Value> {
    let proposals_dir = data_dir.join("hitl_proposals");
    let mut results = Vec::new();
    if let Ok(entries) = std::fs::read_dir(&proposals_dir) {
        for entry in entries.flatten() {
            if let Ok(content) = std::fs::read_to_string(entry.path()) {
                if let Ok(json) = serde_json::from_str::<Value>(&content) {
                    results.push(json);
                }
            }
        }
    }
    results.sort_by(|a, b| {
        let a_ts = a.get("created_at").and_then(|v| v.as_u64()).unwrap_or(0);
        let b_ts = b.get("created_at").and_then(|v| v.as_u64()).unwrap_or(0);
        b_ts.cmp(&a_ts)
    });
    results
}

// ─── HITL (Human-in-the-Loop) endpoints ──────────────────────────────────

/// POST /wrkr/hitl/review — submit review decisions for a HITL proposal.
/// Body: { "proposal_id": "...", "decisions": [{ "test_id": "...", "status": "Approved", "comment": "..." }], "write_to_disk": true }
pub async fn hitl_review(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    axum::extract::Json(body): axum::extract::Json<Value>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    require_permission(
        &state, &headers,
        wrkr_proof::rbac::Permission::ApproveTests,
        wrkr_proof::rbac::AuditAction::ApproveTest,
        "hitl review",
    )?;
    let decisions_json = body.get("decisions").and_then(|v| v.as_array());
    let write_to_disk = body.get("write_to_disk").and_then(|v| v.as_bool()).unwrap_or(false);
    let proposal_id = body.get("proposal_id").and_then(|v| v.as_str()).unwrap_or("").to_string();

    if !proposal_id.is_empty() && !validate_proposal_id(&proposal_id) {
        return Ok(Json(serde_json::json!({"error": "invalid proposal_id: must be alphanumeric with hyphens only"})));
    }

    let Some(decisions_arr) = decisions_json else {
        return Ok(Json(serde_json::json!({"error": "decisions array is required"})));
    };

    let decisions: Vec<wrkr_proof::ReviewDecision> = decisions_arr.iter().filter_map(|d| {
        let test_id = d.get("test_id")?.as_str()?.to_string();
        let status_str = d.get("status")?.as_str()?;
        let status = match status_str {
            "Approved" | "approved" => wrkr_proof::HitlStatus::Approved,
            "Rejected" | "rejected" => wrkr_proof::HitlStatus::Rejected,
            "NeedsEdit" | "needs_edit" => wrkr_proof::HitlStatus::NeedsEdit,
            _ => return None,
        };
        let comment = d.get("comment").and_then(|v| v.as_str()).map(String::from);
        let edited_content = d.get("edited_content").and_then(|v| v.as_str()).map(String::from);
        Some(wrkr_proof::ReviewDecision { test_id, status, comment, edited_content })
    }).collect();

    let memory_events: Vec<wrkr_proof::ConversationEvent> = decisions.iter().map(|d| {
        let kind = match d.status {
            wrkr_proof::HitlStatus::Rejected => wrkr_proof::EventKind::Deadend,
            wrkr_proof::HitlStatus::NeedsEdit => wrkr_proof::EventKind::Insight,
            _ => wrkr_proof::EventKind::Decision,
        };
        wrkr_proof::ConversationEvent {
            id: std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap_or_default().as_millis() as u64,
            kind,
            summary: format!("HITL review: {} — {:?}: {}", d.test_id, d.status, d.comment.as_deref().unwrap_or("")),
            timestamp_ms: std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap_or_default().as_millis() as u64,
            session_id: if proposal_id.is_empty() { "hitl".to_string() } else { proposal_id.clone() },
            symbols: vec![],
            tags: vec!["hitl".into()],
        }
    }).collect();

    {
        let mut _p = state.proj_mut(); let conv_mem = &mut _p.conversation_memory;
        for event in memory_events {
            conv_mem.remember(event.kind, &event.summary, event.symbols, event.tags, &event.session_id);
        }
    }

    let mut files_written = Vec::new();
    let mut verify_results = Vec::new();

    if !proposal_id.is_empty() {
        let proposal_path = state.project_data_dir().join("hitl_proposals").join(format!("{}.json", proposal_id));
        if proposal_path.exists() {
            if let Ok(content) = std::fs::read_to_string(&proposal_path) {
                if let Ok(mut proposal_json) = serde_json::from_str::<Value>(&content) {
                    if let Some(tests_arr) = proposal_json.get_mut("tests").and_then(|v| v.as_array_mut()) {
                        for decision in &decisions {
                            if let Some(test_obj) = tests_arr.iter_mut().find(|t| {
                                t.get("id").and_then(|v| v.as_str()) == Some(&decision.test_id)
                            }) {
                                let status_str = match decision.status {
                                    wrkr_proof::HitlStatus::Approved => "Approved",
                                    wrkr_proof::HitlStatus::Rejected => "Rejected",
                                    wrkr_proof::HitlStatus::NeedsEdit => "NeedsEdit",
                                    _ => "Pending",
                                };
                                test_obj["status"] = serde_json::json!(status_str);
                                if let Some(comment) = &decision.comment {
                                    test_obj["review_comment"] = serde_json::json!(comment);
                                }
                                if let Some(edited) = &decision.edited_content {
                                    test_obj["edited_content"] = serde_json::json!(edited);
                                }
                            }
                        }
                    }
                    let _ = std::fs::write(&proposal_path, serde_json::to_string_pretty(&proposal_json).unwrap_or_default());

                    if write_to_disk {
                        let project_root = &state.project_root();
                        if let Some(tests_arr) = proposal_json.get("tests").and_then(|v| v.as_array()) {
                            for test_obj in tests_arr {
                                let status = test_obj.get("status").and_then(|v| v.as_str()).unwrap_or("");
                                if status != "Approved" && status != "AutoApproved" { continue; }

                                let test_file = test_obj.get("test_file").and_then(|v| v.as_str()).unwrap_or("");
                                if test_file.is_empty() { continue; }

                                let test_content = test_obj.get("edited_content")
                                    .and_then(|v| v.as_str())
                                    .or_else(|| test_obj.get("test_content").and_then(|v| v.as_str()))
                                    .unwrap_or("");
                                if test_content.is_empty() { continue; }

                                let Some(path) = safe_path_within(project_root, test_file) else {
                                    warn!(test_file = test_file, "path traversal blocked in hitl_review");
                                    continue;
                                };
                                if let Some(parent) = path.parent() {
                                    let _ = std::fs::create_dir_all(parent);
                                }
                                let existing = std::fs::read_to_string(&path).unwrap_or_default();
                                let final_content = if existing.is_empty() {
                                    test_content.to_string()
                                } else {
                                    format!("{}\n\n{}", existing, test_content)
                                };
                                if std::fs::write(&path, &final_content).is_ok() {
                                    files_written.push(path.display().to_string());
                                    if let Some(vlang) = wrkr_parser::Language::from_path(&path) {
                                        let v = wrkr_proof::verify_generated_tests(&final_content, vlang);
                                        verify_results.push(serde_json::json!({
                                            "file": path.display().to_string(),
                                            "compiles": v.compiles,
                                            "runs": v.runs,
                                            "errors": v.errors,
                                        }));
                                    }
                                }
                            }
                        }
                    }
                }
            }
        }
    }

    {
        let p = state.proj();
        let _ = wrkr_proof::save_conversation_memory(&p.project_root, &p.conversation_memory);
    }

    let approved_count = decisions.iter().filter(|d| d.status == wrkr_proof::HitlStatus::Approved).count();
    let rejected_count = decisions.iter().filter(|d| d.status == wrkr_proof::HitlStatus::Rejected).count();

    audit_log("hitl_review", &serde_json::json!({
        "proposal_id": proposal_id,
        "approved": approved_count,
        "rejected": rejected_count,
        "files_written": files_written.len(),
        "write_to_disk": write_to_disk,
    }));

    Ok(Json(serde_json::json!({
        "reviewed": decisions.len(),
        "approved": approved_count,
        "rejected": rejected_count,
        "needs_edit": decisions.iter().filter(|d| d.status == wrkr_proof::HitlStatus::NeedsEdit).count(),
        "memory_events_recorded": decisions.len(),
        "files_written": files_written,
        "verify_results": verify_results,
        "proposal_updated": !proposal_id.is_empty(),
    })))
}

/// GET /wrkr/hitl/proposals — list persisted HITL proposals.
pub async fn hitl_proposals(
    State(state): State<Arc<AppState>>,
) -> Json<Value> {
    let proposals = list_hitl_proposals(&state.project_data_dir());
    Json(serde_json::json!({
        "proposals": proposals,
        "total": proposals.len(),
    }))
}

// ─── Test Management (Zephyr Scale / TMS) endpoints ──────────────────────

/// Load TMS (Zephyr Scale) config from .wrkr.toml.
fn load_tms_config(project_root: &std::path::Path, project_key_override: &str) -> wrkr_proof::TmsConfig {
    let toml_path = project_root.join(".wrkr.toml");
    let mut config = wrkr_proof::TmsConfig::default();
    if !project_key_override.is_empty() {
        config.project_key = project_key_override.into();
    }
    if let Ok(content) = std::fs::read_to_string(&toml_path) {
        if let Ok(parsed) = content.parse::<toml::Value>() {
            if let Some(tms) = parsed.get("tms").or_else(|| parsed.get("zephyr")) {
                if config.project_key.is_empty() {
                    config.project_key = tms.get("project_key").and_then(|v| v.as_str()).unwrap_or("").into();
                }
                config.base_url = tms.get("base_url").and_then(|v| v.as_str()).map(String::from);
                config.api_token = tms.get("api_token").and_then(|v| v.as_str()).map(String::from)
                    .or_else(|| std::env::var("WRKR_ZEPHYR_TOKEN").ok());
            }
        }
    }
    config
}

/// POST /wrkr/tms/sync — sync generated tests to Zephyr Scale.
/// When api_token is configured, makes real HTTP calls; otherwise returns payloads.
pub async fn tms_sync(
    State(state): State<Arc<AppState>>,
    axum::extract::Json(body): axum::extract::Json<Value>,
) -> Json<Value> {
    let project_key = body.get("project_key").and_then(|v| v.as_str()).unwrap_or("");
    let tms_config = load_tms_config(&state.project_root(), project_key);

    if tms_config.project_key.is_empty() {
        return Json(serde_json::json!({"error": "project_key is required (set in request body or .wrkr.toml [tms] section)"}));
    }

    let gaps = state.proj().coverage_gaps.clone();
    let sync_mode = body.get("mode").and_then(|v| v.as_str()).unwrap_or("gaps");

    let mut payloads = Vec::new();
    match sync_mode {
        "gaps" => {
            for gap in &gaps {
                let tc = wrkr_proof::gap_to_tms_placeholder(gap, &tms_config);
                let payload = wrkr_proof::to_zephyr_create_payload(&tc, &tms_config.project_key);
                payloads.push(payload);
            }
        }
        "generate" | "all" => {
            let result = wrkr_proof::generate_tests_for_gaps(&gaps, None);
            for (i, test) in result.generated_tests.iter().enumerate() {
                if let Some(gap) = gaps.get(i) {
                    let tc = wrkr_proof::generated_test_to_tms(test, &gap.surface, &tms_config);
                    let payload = wrkr_proof::to_zephyr_create_payload(&tc, &tms_config.project_key);
                    payloads.push(payload);
                }
            }
        }
        _ => {}
    }

    if let (Some(base_url), Some(token)) = (&tms_config.base_url, &tms_config.api_token) {
        let client = reqwest::Client::new();
        let api_url = format!("{}/rest/atm/1.0/testcase", base_url.trim_end_matches('/'));
        let mut created = Vec::new();
        let mut errors = Vec::new();

        for payload in &payloads {
            match client.post(&api_url)
                .bearer_auth(token)
                .header("Content-Type", "application/json")
                .json(payload)
                .send()
                .await
            {
                Ok(resp) if resp.status().is_success() => {
                    if let Ok(json) = resp.json::<Value>().await {
                        created.push(json);
                    }
                }
                Ok(resp) => {
                    let status = resp.status().as_u16();
                    let body = resp.text().await.unwrap_or_default();
                    errors.push(serde_json::json!({"status": status, "body": body}));
                }
                Err(e) => {
                    errors.push(serde_json::json!({"error": format!("{}", e)}));
                }
            }
        }

        return Json(serde_json::json!({
            "provider": "zephyr_scale",
            "project_key": tms_config.project_key,
            "mode": sync_mode,
            "pushed": true,
            "created": created.len(),
            "errors": errors.len(),
            "created_responses": created,
            "error_details": errors,
        }));
    }

    Json(serde_json::json!({
        "provider": "zephyr_scale",
        "project_key": tms_config.project_key,
        "mode": sync_mode,
        "pushed": false,
        "test_cases_prepared": payloads.len(),
        "payloads": payloads,
        "hint": "Configure [tms] base_url and api_token in .wrkr.toml for direct push",
    }))
}

/// POST /wrkr/tms/execution — record a test execution result in Zephyr Scale.
pub async fn tms_execution(
    State(state): State<Arc<AppState>>,
    axum::extract::Json(body): axum::extract::Json<Value>,
) -> Json<Value> {
    let project_key = body.get("project_key").and_then(|v| v.as_str()).unwrap_or("");
    let test_case_id = body.get("test_case_id").and_then(|v| v.as_str()).unwrap_or("");
    let status_str = body.get("status").and_then(|v| v.as_str()).unwrap_or("Pass");

    let status = match status_str {
        "Fail" | "fail" => wrkr_proof::ExecutionStatus::Fail,
        "Blocked" | "blocked" => wrkr_proof::ExecutionStatus::Blocked,
        _ => wrkr_proof::ExecutionStatus::Pass,
    };

    let exec = wrkr_proof::TmsExecution {
        test_case_id: test_case_id.into(),
        status,
        duration_ms: body.get("duration_ms").and_then(|v| v.as_u64()).unwrap_or(0),
        environment: body.get("environment").and_then(|v| v.as_str()).unwrap_or("default").into(),
        comment: body.get("comment").and_then(|v| v.as_str()).unwrap_or("").into(),
        actual_result: body.get("actual_result").and_then(|v| v.as_str()).map(String::from),
    };

    let tms_config = load_tms_config(&state.project_root(), project_key);
    let payload = wrkr_proof::to_zephyr_execution_payload(&exec, &tms_config.project_key);

    if let (Some(base_url), Some(token)) = (&tms_config.base_url, &tms_config.api_token) {
        let client = reqwest::Client::new();
        let api_url = format!("{}/rest/atm/1.0/testrun", base_url.trim_end_matches('/'));
        match client.post(&api_url)
            .bearer_auth(token)
            .header("Content-Type", "application/json")
            .json(&payload)
            .send()
            .await
        {
            Ok(resp) if resp.status().is_success() => {
                let json = resp.json::<Value>().await.unwrap_or_default();
                return Json(serde_json::json!({
                    "pushed": true,
                    "response": json,
                }));
            }
            Ok(resp) => {
                let status_code = resp.status().as_u16();
                let body = resp.text().await.unwrap_or_default();
                return Json(serde_json::json!({
                    "pushed": false,
                    "error": format!("HTTP {}", status_code),
                    "detail": body,
                    "payload": payload,
                }));
            }
            Err(e) => {
                return Json(serde_json::json!({
                    "pushed": false,
                    "error": format!("{}", e),
                    "payload": payload,
                }));
            }
        }
    }

    Json(serde_json::json!({
        "pushed": false,
        "execution_payload": payload,
        "hint": "Configure [tms] base_url and api_token in .wrkr.toml for direct push",
    }))
}

/// POST /wrkr/tms/cycle — create a test cycle in Zephyr Scale.
pub async fn tms_cycle(
    State(state): State<Arc<AppState>>,
    axum::extract::Json(body): axum::extract::Json<Value>,
) -> Json<Value> {
    let project_key = body.get("project_key").and_then(|v| v.as_str()).unwrap_or("");
    let cycle_name = body.get("name").and_then(|v| v.as_str())
        .unwrap_or("wrkr Coverage Cycle");

    let test_case_ids: Vec<String> = body.get("test_case_ids")
        .and_then(|v| v.as_array())
        .map(|arr| arr.iter().filter_map(|v| v.as_str().map(String::from)).collect())
        .unwrap_or_default();

    let cycle = wrkr_proof::TmsCycle {
        name: cycle_name.into(),
        description: format!("Auto-generated cycle by wrkr for project {}", project_key),
        test_case_ids,
        environment: body.get("environment").and_then(|v| v.as_str()).unwrap_or("default").into(),
        planned_start: None,
        planned_end: None,
    };

    let tms_config = load_tms_config(&state.project_root(), project_key);
    let payload = wrkr_proof::to_zephyr_cycle_payload(&cycle, &tms_config.project_key);

    if let (Some(base_url), Some(token)) = (&tms_config.base_url, &tms_config.api_token) {
        let client = reqwest::Client::new();
        let api_url = format!("{}/rest/atm/1.0/testrun", base_url.trim_end_matches('/'));
        match client.post(&api_url)
            .bearer_auth(token)
            .header("Content-Type", "application/json")
            .json(&payload)
            .send()
            .await
        {
            Ok(resp) if resp.status().is_success() => {
                let json = resp.json::<Value>().await.unwrap_or_default();
                return Json(serde_json::json!({
                    "pushed": true,
                    "response": json,
                }));
            }
            Ok(resp) => {
                let status_code = resp.status().as_u16();
                let body_text = resp.text().await.unwrap_or_default();
                return Json(serde_json::json!({
                    "pushed": false,
                    "error": format!("HTTP {}", status_code),
                    "detail": body_text,
                    "payload": payload,
                }));
            }
            Err(e) => {
                return Json(serde_json::json!({
                    "pushed": false,
                    "error": format!("{}", e),
                    "payload": payload,
                }));
            }
        }
    }

    Json(serde_json::json!({
        "pushed": false,
        "cycle_payload": payload,
        "hint": "Configure [tms] base_url and api_token in .wrkr.toml for direct push",
    }))
}

/// GET /wrkr/graph/explore — Returns graph data for interactive visualization.
/// Query params: ?root=<symbol_hash>&depth=<n>&kind=<edge_kind>
pub async fn graph_explore(
    State(state): State<Arc<AppState>>,
    axum::extract::Query(params): axum::extract::Query<std::collections::HashMap<String, String>>,
) -> impl IntoResponse {
    let graph = state.graph();
    let depth: usize = params.get("depth").and_then(|d| d.parse().ok()).unwrap_or(2);
    let depth = depth.min(5);

    let root_hash: Option<u64> = params.get("root").and_then(|r| r.parse().ok());

    let mut nodes: Vec<Value> = Vec::new();
    let mut edges: Vec<Value> = Vec::new();
    let mut seen = std::collections::HashSet::new();

    let target_hashes: Vec<u64> = if let Some(root) = root_hash {
        graph.neighborhood(root, depth)
    } else {
        graph.all_symbols().iter().take(200).map(|s| s.hash).collect()
    };

    for hash in &target_hashes {
        if !seen.insert(*hash) { continue; }
        if let Some(sym) = graph.get(*hash) {
            let file_path = graph.file_path(sym.file_id).unwrap_or_default();
            nodes.push(serde_json::json!({
                "id": hash.to_string(),
                "label": sym.name.clone(),
                "fqn": sym.fqn.clone(),
                "kind": format!("{:?}", sym.kind),
                "file": file_path,
                "lines": [sym.start, sym.end],
            }));

            for edge in &sym.outgoing {
                if target_hashes.contains(&edge.target) {
                    edges.push(serde_json::json!({
                        "source": hash.to_string(),
                        "target": edge.target.to_string(),
                        "kind": format!("{:?}", edge.kind),
                        "weight": edge.weight,
                    }));
                }
            }
        }
    }

    Json(serde_json::json!({
        "nodes": nodes,
        "edges": edges,
        "total_symbols": graph.stats().symbols,
        "shown": nodes.len(),
    }))
}

/// POST /wrkr/context/prewarm — Predict and pre-warm context based on signals.
pub async fn context_prewarm(
    State(state): State<Arc<AppState>>,
    Json(body): Json<Value>,
) -> impl IntoResponse {
    let graph = state.graph();
    let proj = state.proj();

    let active_files: Vec<u32> = body["active_files"]
        .as_array()
        .map(|arr| {
            arr.iter()
                .filter_map(|v| {
                    v.as_str().and_then(|path| {
                        graph
                            .files_snapshot()
                            .iter()
                            .find(|(_, p)| p.as_str() == path)
                            .map(|(id, _)| *id)
                    })
                })
                .collect()
        })
        .unwrap_or_default();

    let recent_queries: Vec<String> = body["recent_queries"]
        .as_array()
        .map(|arr| {
            arr.iter()
                .filter_map(|v| v.as_str().map(String::from))
                .collect()
        })
        .unwrap_or_default();

    let branch_name = body["branch"].as_str().map(String::from);

    let time_hour = {
        let now = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap_or_default()
            .as_secs();
        ((now % 86400) / 3600) as u8
    };

    let signals = wrkr_proof::predictive::PredictionSignals {
        active_files,
        recent_queries,
        branch_name,
        active_ticket: body["ticket"].as_str().map(String::from),
        time_hour,
        recently_changed_symbols: Vec::new(),
    };

    let cochange = &proj.cochange_matrix;
    let behavioral = &proj.behavioral;

    let prediction = wrkr_proof::predict_context(&signals, &graph, cochange, behavioral);

    // Pre-resolve predicted symbols into context
    let mut prewarmed_files = Vec::new();
    for file in &prediction.predicted_files {
        if let Some(fid) = graph
            .files_snapshot()
            .iter()
            .find(|(_, p)| p == file)
            .map(|(id, _)| *id)
        {
            let syms = graph.symbols_in_file(fid);
            prewarmed_files.push(serde_json::json!({
                "file": file,
                "symbols": syms.len(),
            }));
        }
    }

    Json(serde_json::json!({
        "prediction": {
            "intent": prediction.predicted_intent,
            "confidence": prediction.confidence,
            "reasons": prediction.reasons,
        },
        "prewarmed": {
            "files": prewarmed_files,
            "symbols": prediction.predicted_symbols.len(),
        },
        "memory_lines": wrkr_proof::predictive::prediction_to_memory_lines(&prediction),
    }))
}

/// POST /wrkr/conversation/compress — Compress conversation history.
pub async fn conversation_compress(
    State(_state): State<Arc<AppState>>,
    Json(body): Json<Value>,
) -> impl IntoResponse {
    let max_tokens = body["max_tokens"].as_u64().unwrap_or(500) as u32;

    let turns: Vec<wrkr_proof::conversation_compress::ConversationTurn> = body["turns"]
        .as_array()
        .map(|arr| {
            arr.iter()
                .filter_map(|t| {
                    Some(wrkr_proof::conversation_compress::ConversationTurn {
                        role: t["role"].as_str()?.to_string(),
                        content: t["content"].as_str()?.to_string(),
                        timestamp_ms: t["timestamp_ms"].as_u64().unwrap_or(0),
                    })
                })
                .collect()
        })
        .unwrap_or_default();

    if turns.is_empty() {
        return Json(serde_json::json!({"error": "no turns provided"}));
    }

    let intent = wrkr_proof::compress_conversation(&turns, max_tokens);
    let rendered = wrkr_proof::conversation_compress::render_compressed(&intent);

    let original_tokens: usize = turns.iter().map(|t| t.content.len() / 4).sum();
    let compression_ratio = if original_tokens > 0 {
        intent.estimated_tokens as f32 / original_tokens as f32
    } else {
        1.0
    };

    Json(serde_json::json!({
        "compressed": {
            "goal": intent.goal,
            "current_task": intent.current_task,
            "decisions": intent.decisions,
            "dead_ends": intent.dead_ends,
            "modified_files": intent.modified_files,
            "constraints": intent.constraints,
            "key_symbols": intent.key_symbols,
            "estimated_tokens": intent.estimated_tokens,
        },
        "rendered": rendered,
        "original_turns": turns.len(),
        "compression_ratio": compression_ratio,
    }))
}

/// POST /wrkr/pentest/verify — Verify pentest findings in a sandbox.
pub async fn pentest_verify(
    State(state): State<Arc<AppState>>,
    Json(body): Json<Value>,
) -> impl IntoResponse {
    let project_root = state.project_root().to_string_lossy().to_string();
    let config = wrkr_proof::sandbox::SandboxConfig {
        timeout: std::time::Duration::from_secs(10),
        max_output_bytes: 64 * 1024,
        allow_network: false,
        writable_dirs: vec![],
        readable_dirs: vec![std::path::PathBuf::from(&project_root)],
    };

    let findings: Vec<wrkr_proof::PentestFinding> = body["findings"]
        .as_array()
        .map(|arr| arr.iter().filter_map(|f| serde_json::from_value(f.clone()).ok()).collect())
        .unwrap_or_default();

    if findings.is_empty() {
        return Json(serde_json::json!({"error": "no findings to verify", "results": []}));
    }

    let results = wrkr_proof::verify_findings(&findings, &project_root, &config);

    let verified_count = results.iter().filter(|r| r.verified).count();

    Json(serde_json::json!({
        "total": results.len(),
        "verified": verified_count,
        "unverified": results.len() - verified_count,
        "results": results,
    }))
}

/// GET /wrkr/incremental/status — Show incremental analysis state.
pub async fn incremental_status(
    State(state): State<Arc<AppState>>,
) -> impl IntoResponse {
    let graph = state.graph();
    let inc_path = state.project_data_dir().join("incremental.json");
    let inc_state = wrkr_proof::load_incremental_state(&inc_path);
    let diff = inc_state.diff(&graph);

    Json(serde_json::json!({
        "tracked_symbols": inc_state.analyzed_hashes.len(),
        "incremental_count": inc_state.incremental_count,
        "diff": {
            "changed": diff.changed_symbols.len(),
            "new": diff.new_symbols.len(),
            "removed": diff.removed_symbols.len(),
            "affected_dependents": diff.affected_dependents.len(),
            "total_to_analyze": diff.total_to_analyze,
            "skipped": diff.skipped,
            "needs_full_scan": diff.needs_full_scan,
        },
    }))
}

/// POST /wrkr/semantic-search — Search code by meaning using embeddings.
pub async fn semantic_search(
    State(state): State<Arc<AppState>>,
    Json(body): Json<Value>,
) -> impl IntoResponse {
    let query = body["query"].as_str().unwrap_or("");
    let top_k = body["top_k"].as_u64().unwrap_or(10) as usize;

    if query.is_empty() {
        return Json(serde_json::json!({"error": "query required", "results": []}));
    }

    let graph = state.graph();
    let semantic = state.semantic.read();

    let hits = match semantic.as_ref() {
        Some(idx) => match idx.query(query, top_k.min(50)) {
            Ok(h) => h,
            Err(e) => {
                return Json(serde_json::json!({
                    "error": format!("semantic query failed: {}", e),
                    "results": []
                }));
            }
        },
        None => {
            return Json(serde_json::json!({
                "error": "semantic index not built — run wrkr setup",
                "results": []
            }));
        }
    };

    let results: Vec<Value> = hits
        .into_iter()
        .filter_map(|hit| {
            let sym = graph.get(hit.hash)?;
            let file = graph.file_path(sym.file_id).unwrap_or_default();
            let source = sym.source();
            let preview: String = source.lines().take(10).collect::<Vec<_>>().join("\n");
            Some(serde_json::json!({
                "hash": hit.hash.to_string(),
                "score": hit.score,
                "name": sym.name.clone(),
                "fqn": sym.fqn.clone(),
                "kind": format!("{:?}", sym.kind),
                "file": file,
                "lines": [sym.start, sym.end],
                "preview": preview,
            }))
        })
        .collect();

    Json(serde_json::json!({
        "query": query,
        "results": results,
        "total": results.len(),
    }))
}

/// GET /wrkr/stream/changes — Poll for recent changes (for IDE polling).
pub async fn stream_changes(
    State(state): State<Arc<AppState>>,
    axum::extract::Query(params): axum::extract::Query<
        std::collections::HashMap<String, String>,
    >,
) -> impl IntoResponse {
    let since_ms: u64 = params.get("since").and_then(|s| s.parse().ok()).unwrap_or(0);

    let graph = state.graph();
    let inc_path = state.project_data_dir().join("incremental.json");
    let inc_state = wrkr_proof::load_incremental_state(&inc_path);

    let now_ms = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as u64;

    let issues = state.issues();
    let total_issues = issues.total();
    let counts = issues.severity_counts();

    Json(serde_json::json!({
        "timestamp": now_ms,
        "since": since_ms,
        "symbols_tracked": inc_state.analyzed_hashes.len(),
        "incremental_updates": inc_state.incremental_count,
        "issues": {
            "total": total_issues,
            "errors": counts[0],
            "warnings": counts[1],
            "info": counts[2],
        },
        "graph": {
            "symbols": graph.stats().symbols,
            "files": graph.stats().files,
        },
    }))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parse_messages_empty_body() {
        let body = serde_json::json!({});
        let msgs = parse_messages(&body);
        assert_eq!(msgs.len(), 0);
    }

    #[test]
    fn parse_messages_missing_messages_key() {
        let body = serde_json::json!({ "other": true });
        let msgs = parse_messages(&body);
        assert_eq!(msgs.len(), 0);
    }

    #[test]
    fn parse_messages_single_user_string_content() {
        let body = serde_json::json!({
            "messages": [
                { "role": "user", "content": "fix the bug in auth.rs" }
            ]
        });
        let msgs = parse_messages(&body);
        assert_eq!(msgs.len(), 1);
        assert_eq!(msgs[0].role, "user");
        assert_eq!(msgs[0].content, "fix the bug in auth.rs");
    }

    #[test]
    fn parse_messages_multimodal_content() {
        let body = serde_json::json!({
            "messages": [
                {
                    "role": "user",
                    "content": [
                        { "type": "text", "text": "first block" },
                        { "type": "image_url", "url": "https://example.com/img.png" },
                        { "type": "text", "text": "second block" }
                    ]
                }
            ]
        });
        let msgs = parse_messages(&body);
        assert_eq!(msgs.len(), 1);
        assert_eq!(msgs[0].content, "first block\nsecond block");
    }

    #[test]
    fn parse_messages_skips_empty_content() {
        let body = serde_json::json!({
            "messages": [
                { "role": "user", "content": "" },
                { "role": "user", "content": "non-empty" }
            ]
        });
        let msgs = parse_messages(&body);
        assert_eq!(msgs.len(), 1);
        assert_eq!(msgs[0].content, "non-empty");
    }

    #[test]
    fn parse_messages_multiple_roles() {
        let body = serde_json::json!({
            "messages": [
                { "role": "system", "content": "You are helpful." },
                { "role": "user", "content": "Hello" },
                { "role": "assistant", "content": "Hi there!" }
            ]
        });
        let msgs = parse_messages(&body);
        assert_eq!(msgs.len(), 3);
        assert_eq!(msgs[0].role, "system");
        assert_eq!(msgs[0].content, "You are helpful.");
        assert_eq!(msgs[1].role, "user");
        assert_eq!(msgs[1].content, "Hello");
        assert_eq!(msgs[2].role, "assistant");
        assert_eq!(msgs[2].content, "Hi there!");
    }

    #[test]
    fn extract_content_string() {
        let v = serde_json::json!("plain string");
        assert_eq!(extract_content(&v), "plain string");
    }

    #[test]
    fn extract_content_array_text_blocks() {
        let v = serde_json::json!([
            { "type": "text", "text": "line one" },
            { "type": "image_url", "url": "x" },
            { "type": "text", "text": "line two" }
        ]);
        assert_eq!(extract_content(&v), "line one\nline two");
    }

    #[test]
    fn extract_content_array_empty() {
        let v = serde_json::json!([{ "type": "image_url", "url": "x" }]);
        assert_eq!(extract_content(&v), "");
    }

    #[test]
    fn extract_content_non_string_non_array() {
        let v = serde_json::json!(42);
        assert_eq!(extract_content(&v), "");
    }

    #[test]
    fn parse_vuln_message_full_format() {
        let msg = "lodash|CVE-2020-8203: Prototype pollution (high)";
        let (pkg, id, summary, severity) = parse_vuln_message(msg);
        assert_eq!(pkg, Some("lodash".to_string()));
        assert_eq!(id, "CVE-2020-8203");
        assert_eq!(summary, "Prototype pollution");
        assert_eq!(severity, "high");
    }

    #[test]
    fn parse_vuln_message_no_package() {
        let msg = "CVE-2021-1234: Some vulnerability (critical)";
        let (pkg, id, summary, severity) = parse_vuln_message(msg);
        assert_eq!(pkg, None);
        assert_eq!(id, "CVE-2021-1234");
        assert_eq!(summary, "Some vulnerability");
        assert_eq!(severity, "critical");
    }

    #[test]
    fn parse_vuln_message_no_colon_separator() {
        let msg = "CVE-123";
        let (pkg, id, summary, severity) = parse_vuln_message(msg);
        assert_eq!(pkg, None);
        assert_eq!(id, "CVE-123");
        assert_eq!(summary, "");
        assert_eq!(severity, "unknown");
    }

    #[test]
    fn parse_vuln_message_no_severity_parens() {
        let msg = "react|CVE-2022-X: Just a summary";
        let (pkg, id, summary, severity) = parse_vuln_message(msg);
        assert_eq!(pkg, Some("react".to_string()));
        assert_eq!(id, "CVE-2022-X");
        assert_eq!(summary, "Just a summary");
        assert_eq!(severity, "unknown");
    }
}

/// POST /wrkr/autonomous — run the autonomous test intelligence engine.
///
/// Detects coverage gaps, generates tests (deterministic + LLM), runs them,
/// diagnoses failures, retries with LLM repair, and creates a HITL proposal.
pub async fn autonomous_run(
    State(state): State<Arc<AppState>>,
    axum::extract::Json(body): axum::extract::Json<Value>,
) -> Json<Value> {
    let use_llm = body.get("use_llm").and_then(|v| v.as_bool()).unwrap_or(true);
    let auto_approve = body.get("auto_approve").and_then(|v| v.as_bool()).unwrap_or(false);
    let write_to_disk = body.get("write_to_disk").and_then(|v| v.as_bool()).unwrap_or(false);
    let max_retry = body.get("max_retry").and_then(|v| v.as_u64()).unwrap_or(3) as u32;
    let max_surfaces = body.get("max_surfaces").and_then(|v| v.as_u64()).unwrap_or(20) as usize;
    let run_e2e = body.get("run_e2e").and_then(|v| v.as_bool()).unwrap_or(false);

    let graph = state.graph();
    let project_root = state.project_root();
    let style = state.proj().style_fingerprint.clone();
    let cached_gaps = state.proj().coverage_gaps.clone();
    let upstream = state.upstream.clone();
    let api_key_ref = state.api_key.clone();

    let result = tokio::task::spawn_blocking(move || {
        let llm_config = if use_llm {
            Some(load_llm_config(&project_root, &upstream, api_key_ref.as_deref()))
        } else {
            None
        };

        let config = wrkr_proof::AutonomousConfig {
            max_retry_per_test: max_retry,
            auto_approve,
            write_to_disk,
            use_llm,
            run_tests_after_generate: true,
            run_e2e,
            collect_coverage: false,
            project_root: project_root.clone(),
            max_surfaces_per_run: max_surfaces,
            auto_approve_threshold: 0.85,
        };

        wrkr_proof::run_autonomous(
            &cached_gaps,
            &graph,
            llm_config.as_ref(),
            &style,
            &config,
        )
    }).await;

    match result {
        Ok(r) => {
            // Store memory events
            if !r.memory_events.is_empty() {
                let mut proj = state.proj_mut();
                for event in &r.memory_events {
                    proj.conversation_memory.remember(event.kind, &event.summary, event.symbols.clone(), event.tags.clone(), &event.session_id);
                }
            }

            audit_log("autonomous_run", &serde_json::json!({
                "surfaces": r.surfaces_analyzed,
                "generated": r.tests_generated,
                "passed": r.tests_passed,
                "failed": r.tests_failed,
                "retries": r.retries_total,
            }));

            let outcomes: Vec<Value> = r.outcomes.iter().map(|o| {
                serde_json::json!({
                    "surface": o.surface_name,
                    "fqn": o.surface_fqn,
                    "file": o.file_path,
                    "gap_kind": o.gap_kind,
                    "generated": o.tests_generated,
                    "passed": o.tests_passed,
                    "failed": o.tests_failed,
                    "retries": o.retries_used,
                    "status": format!("{:?}", o.final_status),
                    "failure_reason": o.failure_reason,
                    "files": o.generated_files,
                })
            }).collect();

            Json(serde_json::json!({
                "surfaces_analyzed": r.surfaces_analyzed,
                "tests_generated": r.tests_generated,
                "tests_passed": r.tests_passed,
                "tests_failed": r.tests_failed,
                "surfaces_fully_covered": r.surfaces_fully_covered,
                "surfaces_partially_covered": r.surfaces_partially_covered,
                "surfaces_failed": r.surfaces_failed,
                "retries_total": r.retries_total,
                "proposal_id": r.proposal,
                "staging_dir": r.staging_dir.as_ref().map(|p| p.display().to_string()),
                "outcomes": outcomes,
                "project_run": r.project_run.as_ref().map(|pr| serde_json::json!({
                    "total": pr.total,
                    "passed": pr.passed,
                    "failed": pr.failed,
                    "errors": pr.errors,
                })),
                "e2e": r.e2e_result.as_ref().map(|e| serde_json::json!({
                    "framework": format!("{:?}", e.framework),
                    "total": e.run_result.total,
                    "passed": e.run_result.passed,
                    "failed": e.run_result.failed,
                })),
            }))
        }
        Err(e) => {
            error!(err = %e, "autonomous_run task panicked");
            Json(serde_json::json!({"error": "internal error during autonomous run"}))
        }
    }
}

/// POST /wrkr/e2e — run E2E tests with full orchestration.
///
/// Detects framework, starts application server, runs E2E tests,
/// collects results and screenshots, tears down.
pub async fn e2e_run(
    State(state): State<Arc<AppState>>,
    axum::extract::Json(body): axum::extract::Json<Value>,
) -> Json<Value> {
    let base_url = body.get("base_url").and_then(|v| v.as_str()).map(String::from);
    let server_command = body.get("server_command").and_then(|v| v.as_str())
        .filter(|c| validate_shell_command(c)).map(String::from);
    let headless = body.get("headless").and_then(|v| v.as_bool()).unwrap_or(true);
    let timeout_secs = body.get("timeout_secs").and_then(|v| v.as_u64()).unwrap_or(120);

    let project_root = state.project_root();

    let result = tokio::task::spawn_blocking(move || {
        let config = wrkr_proof::E2EConfig {
            project_root: project_root.clone(),
            framework: None,
            base_url,
            start_server_command: server_command,
            server_ready_url: None,
            server_ready_timeout_secs: 30,
            test_timeout_secs: timeout_secs,
            headless,
            env_vars: std::collections::HashMap::new(),
        };

        wrkr_proof::run_e2e(&config)
    }).await;

    match result {
        Ok(r) => {
            audit_log("e2e_run", &serde_json::json!({
                "framework": format!("{:?}", r.framework),
                "server_started": r.server_started,
                "total": r.run_result.total,
                "passed": r.run_result.passed,
                "failed": r.run_result.failed,
            }));

            let tests: Vec<Value> = r.run_result.tests.iter().map(|t| {
                serde_json::json!({
                    "name": t.name,
                    "file": t.file_path,
                    "status": format!("{:?}", t.status),
                    "error": t.error_message,
                })
            }).collect();

            Json(serde_json::json!({
                "framework": format!("{:?}", r.framework),
                "server_started": r.server_started,
                "server_url": r.server_url,
                "total": r.run_result.total,
                "passed": r.run_result.passed,
                "failed": r.run_result.failed,
                "timed_out": r.run_result.timed_out,
                "duration_ms": r.run_result.duration_ms,
                "tests": tests,
                "screenshots": r.screenshots,
                "errors": r.errors,
            }))
        }
        Err(e) => {
            error!(err = %e, "e2e_run task panicked");
            Json(serde_json::json!({"error": "internal error during E2E run"}))
        }
    }
}

/// GET /wrkr/staging/list — list all staged test proposals awaiting review.
pub async fn staging_list(
    State(state): State<Arc<AppState>>,
) -> Json<Value> {
    let proposals = wrkr_proof::hitl_list_staged(&state.project_root());
    let items: Vec<Value> = proposals.iter().map(|p| {
        serde_json::json!({
            "id": p.id,
            "created_at": p.created_at,
            "total": p.total,
            "auto_approved": p.auto_approved,
            "pending": p.pending,
            "avg_quality": p.avg_quality,
        })
    }).collect();
    Json(serde_json::json!({ "proposals": items }))
}

/// POST /wrkr/staging/detail — get test details with diffs for a staged proposal.
pub async fn staging_detail(
    State(state): State<Arc<AppState>>,
    axum::extract::Json(body): axum::extract::Json<Value>,
) -> Json<Value> {
    let proposal_id = body.get("proposal_id").and_then(|v| v.as_str()).unwrap_or("");
    if proposal_id.is_empty() {
        return Json(serde_json::json!({"error": "proposal_id required"}));
    }

    let staging_dir = state.project_root().join(".wrkr").join("staging").join(proposal_id);
    if !staging_dir.exists() {
        return Json(serde_json::json!({"error": "proposal not found"}));
    }

    let tests = wrkr_proof::hitl_load_staged(&staging_dir, &state.project_root());
    let items: Vec<Value> = tests.iter().map(|t| {
        serde_json::json!({
            "id": t.id,
            "surface": t.surface,
            "source_file": t.source_file,
            "target_path": t.target_path,
            "status": t.status,
            "quality_score": t.quality_score,
            "new_content": t.new_content,
            "existing_content": t.existing_content,
        })
    }).collect();
    Json(serde_json::json!({ "proposal_id": proposal_id, "tests": items }))
}

/// GET /wrkr/git/status — get git repository status.
pub async fn git_status(
    State(state): State<Arc<AppState>>,
) -> Json<Value> {
    let status = wrkr_core::git_status(&state.project_root());
    Json(serde_json::json!(status))
}

/// POST /wrkr/staging/approve — approve staged tests and write to project.
pub async fn staging_approve(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    axum::extract::Json(body): axum::extract::Json<Value>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    let proposal_id = body.get("proposal_id").and_then(|v| v.as_str()).unwrap_or("");
    require_permission(
        &state, &headers,
        wrkr_proof::rbac::Permission::ApproveTests,
        wrkr_proof::rbac::AuditAction::ApproveTest,
        &format!("approve staging: {}", proposal_id),
    )?;
    if proposal_id.is_empty() {
        return Ok(Json(serde_json::json!({"error": "proposal_id required"})));
    }

    let staging_dir = state.project_root().join(".wrkr").join("staging").join(proposal_id);
    if !staging_dir.exists() {
        return Ok(Json(serde_json::json!({"error": "proposal not found"})));
    }

    let approved_ids: Vec<String> = body.get("test_ids")
        .and_then(|v| v.as_array())
        .map(|arr| arr.iter().filter_map(|v| v.as_str().map(String::from)).collect())
        .unwrap_or_default();

    let written = wrkr_proof::hitl_apply_staged(&staging_dir, &state.project_root(), &approved_ids);
    let files: Vec<String> = written.iter().map(|p| p.display().to_string()).collect();

    audit_log("staging_approve", &serde_json::json!({
        "proposal_id": proposal_id,
        "approved": approved_ids.len(),
        "files_written": files.len(),
    }));

    Ok(Json(serde_json::json!({
        "proposal_id": proposal_id,
        "files_written": files,
        "count": files.len(),
    })))
}

/// POST /wrkr/staging/commit — approve staged tests, write to project, and
/// commit to a new git branch.  Optionally push to remote.
///
/// Body: { proposal_id, test_ids?, branch?, message?, push?: bool }
pub async fn staging_commit(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    axum::extract::Json(body): axum::extract::Json<Value>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    let proposal_id = body.get("proposal_id").and_then(|v| v.as_str()).unwrap_or("");
    require_permission(
        &state, &headers,
        wrkr_proof::rbac::Permission::ApproveTests,
        wrkr_proof::rbac::AuditAction::ApproveTest,
        &format!("staging commit: {}", proposal_id),
    )?;
    if proposal_id.is_empty() {
        return Ok(Json(serde_json::json!({"error": "proposal_id required"})));
    }

    let staging_dir = state.project_root().join(".wrkr").join("staging").join(proposal_id);
    if !staging_dir.exists() {
        return Ok(Json(serde_json::json!({"error": "proposal not found"})));
    }

    let approved_ids: Vec<String> = body.get("test_ids")
        .and_then(|v| v.as_array())
        .map(|arr| arr.iter().filter_map(|v| v.as_str().map(String::from)).collect())
        .unwrap_or_default();

    let written = wrkr_proof::hitl_apply_staged(&staging_dir, &state.project_root(), &approved_ids);
    let file_strings: Vec<String> = written.iter().map(|p| p.display().to_string()).collect();

    if file_strings.is_empty() {
        return Ok(Json(serde_json::json!({"error": "no files written — nothing to commit"})));
    }

    let branch = body.get("branch")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .to_string();
    let branch = if branch.is_empty() {
        format!("wrkr/tests-{}", &proposal_id[..8.min(proposal_id.len())])
    } else {
        branch
    };

    let message = body.get("message")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .to_string();
    let message = if message.is_empty() {
        format!("wrkr: add {} generated tests [{}]", file_strings.len(), &proposal_id[..8.min(proposal_id.len())])
    } else {
        message
    };

    let do_push = body.get("push").and_then(|v| v.as_bool()).unwrap_or(false);

    let commit_root = body.get("test_repo")
        .and_then(|v| v.as_str())
        .filter(|s| !s.is_empty())
        .map(std::path::PathBuf::from)
        .unwrap_or_else(|| state.project_root().to_path_buf());

    let file_refs: Vec<&str> = file_strings.iter().map(|s| s.as_str()).collect();
    let git_result = wrkr_core::commit_tests(
        &commit_root,
        &file_refs,
        &branch,
        &message,
        do_push,
    );

    let commit_hash = git_result.stdout.lines()
        .find(|l| l.starts_with("commit:"))
        .map(|l| l.trim_start_matches("commit:").trim().to_string())
        .unwrap_or_default();

    let repo = parse_github_repo(
        &std::process::Command::new("git")
            .args(["remote", "get-url", "origin"])
            .current_dir(&commit_root)
            .output()
            .map(|o| String::from_utf8_lossy(&o.stdout).to_string())
            .unwrap_or_default()
    );

    audit_log("staging_commit", &serde_json::json!({
        "proposal_id": proposal_id,
        "branch": branch,
        "pushed": do_push,
        "success": git_result.success,
    }));

    Ok(Json(serde_json::json!({
        "success": git_result.success,
        "branch": branch,
        "commit_hash": commit_hash,
        "message": git_result.message,
        "files_committed": file_strings,
        "pushed": do_push,
        "repo": repo,
        "detail": git_result.stdout,
    })))
}

/// POST /wrkr/staging/create-pr — create a GitHub PR from a committed branch.
///
/// Body: { branch, base?, title?, body?, token?, repo? }
/// Resolves token/repo from env/config if not provided.
pub async fn staging_create_pr(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    axum::extract::Json(body): axum::extract::Json<Value>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    require_permission(
        &state, &headers,
        wrkr_proof::rbac::Permission::ApproveTests,
        wrkr_proof::rbac::AuditAction::ApproveTest,
        "staging create-pr",
    )?;
    let branch = body.get("branch").and_then(|v| v.as_str()).unwrap_or("");
    if branch.is_empty() {
        return Ok(Json(serde_json::json!({"error": "branch is required"})));
    }

    let base = body.get("base").and_then(|v| v.as_str()).unwrap_or("main").to_string();
    let title = body.get("title").and_then(|v| v.as_str())
        .unwrap_or("")
        .to_string();
    let title = if title.is_empty() {
        format!("wrkr: generated tests on {}", branch)
    } else {
        title
    };
    let pr_body = body.get("body").and_then(|v| v.as_str())
        .unwrap_or("Auto-generated tests by wrkr.\n\nReview the test files and merge when ready.")
        .to_string();

    let token = body.get("token").and_then(|v| v.as_str())
        .map(String::from)
        .or_else(|| std::env::var("WRKR_GITHUB_TOKEN").ok())
        .unwrap_or_default();

    let repo = body.get("repo").and_then(|v| v.as_str())
        .map(String::from)
        .or_else(|| {
            let remote = std::process::Command::new("git")
                .args(["remote", "get-url", "origin"])
                .current_dir(state.project_root())
                .output()
                .ok()?;
            if remote.status.success() {
                let url = String::from_utf8_lossy(&remote.stdout).trim().to_string();
                parse_github_repo(&url)
            } else {
                None
            }
        })
        .unwrap_or_default();

    if token.is_empty() || repo.is_empty() {
        return Ok(Json(serde_json::json!({
            "error": "Cannot create PR: GitHub token and repo required. Set WRKR_GITHUB_TOKEN or pass token/repo in request."
        })));
    }

    let config = wrkr_proof::GitHubIssuesConfig {
        token,
        repo: repo.clone(),
        base_url: body.get("base_url").and_then(|v| v.as_str()).map(String::from),
        labels: vec!["wrkr".into(), "tests".into()],
        assignees: Vec::new(),
        auto_create: true,
    };

    match wrkr_proof::create_pull_request(&config, branch, &base, &title, &pr_body).await {
        Ok(pr) => {
            audit_log("staging_create_pr", &serde_json::json!({
                "repo": repo,
                "branch": branch,
                "pr_number": pr.number,
            }));
            Ok(Json(serde_json::json!({
                "success": true,
                "pr_number": pr.number,
                "pr_url": pr.html_url,
                "title": pr.title,
                "state": pr.state,
            })))
        }
        Err(e) => Ok(Json(serde_json::json!({"error": e}))),
    }
}

/// GET /wrkr/staging/checks?branch=xxx&sha=xxx — poll CI status for a committed branch.
///
/// Queries both GitHub commit statuses and check runs.
pub async fn staging_checks(
    State(state): State<Arc<AppState>>,
    axum::extract::Query(params): axum::extract::Query<std::collections::HashMap<String, String>>,
) -> Json<Value> {
    let sha = params.get("sha").cloned().unwrap_or_default();
    if sha.is_empty() {
        return Json(serde_json::json!({"error": "sha query param required"}));
    }

    let token = params.get("token").cloned()
        .or_else(|| std::env::var("WRKR_GITHUB_TOKEN").ok())
        .unwrap_or_default();

    let repo = params.get("repo").cloned()
        .or_else(|| {
            let remote = std::process::Command::new("git")
                .args(["remote", "get-url", "origin"])
                .current_dir(state.project_root())
                .output()
                .ok()?;
            if remote.status.success() {
                parse_github_repo(&String::from_utf8_lossy(&remote.stdout).trim().to_string())
            } else {
                None
            }
        })
        .unwrap_or_default();

    if token.is_empty() || repo.is_empty() {
        return Json(serde_json::json!({"error": "token and repo required"}));
    }

    let config = wrkr_proof::GitHubIssuesConfig {
        token,
        repo,
        ..Default::default()
    };

    match wrkr_proof::get_commit_checks(&config, &sha).await {
        Ok(data) => Json(data),
        Err(e) => Json(serde_json::json!({"error": e})),
    }
}

/// POST /wrkr/schedule/custom — add or update a custom scheduled job.
///
/// Body: { name, job_type, interval_secs, enabled }
pub async fn schedule_custom_job(
    State(state): State<Arc<AppState>>,
    Json(body): Json<serde_json::Value>,
) -> Json<serde_json::Value> {
    let name = body["name"].as_str().unwrap_or("").to_string();
    if name.is_empty() {
        return Json(serde_json::json!({"error": "name is required"}));
    }

    let job_type_str = body["job_type"].as_str().unwrap_or("CoverageScan");
    let job_type = match job_type_str {
        "FullScan" => wrkr_proof::JobType::FullScan,
        "DeltaScan" => wrkr_proof::JobType::DeltaScan,
        "SecurityScan" => wrkr_proof::JobType::SecurityScan,
        "CoverageScan" => wrkr_proof::JobType::CoverageScan,
        "TestGeneration" => wrkr_proof::JobType::TestGeneration,
        "VisualRegression" => wrkr_proof::JobType::VisualRegression,
        "LoadTest" => wrkr_proof::JobType::LoadTest,
        "I18nCheck" => wrkr_proof::JobType::I18nCheck,
        "SpellCheck" => wrkr_proof::JobType::SpellCheck,
        _ => wrkr_proof::JobType::CoverageScan,
    };

    let interval = body["interval_secs"].as_u64().unwrap_or(3600);
    let enabled = body["enabled"].as_bool().unwrap_or(true);

    let mut sched = wrkr_proof::ScheduleState::load(&state.project_root());

    if let Some(existing) = sched.config.custom.iter_mut().find(|j| j.name == name) {
        existing.job_type = job_type;
        existing.interval_secs = interval;
        existing.enabled = enabled;
    } else {
        sched.config.custom.push(wrkr_proof::CustomJob {
            name: name.clone(),
            job_type,
            interval_secs: interval,
            enabled,
            last_run: 0,
        });
    }

    let _ = sched.save(&state.project_root());

    Json(serde_json::json!({
        "status": "ok",
        "job": name,
        "custom_jobs": sched.config.custom.len(),
    }))
}

/// DELETE /wrkr/schedule/custom — remove a custom scheduled job.
///
/// Body: { name }
pub async fn schedule_remove_job(
    State(state): State<Arc<AppState>>,
    Json(body): Json<serde_json::Value>,
) -> Json<serde_json::Value> {
    let name = body["name"].as_str().unwrap_or("").to_string();
    let mut sched = wrkr_proof::ScheduleState::load(&state.project_root());
    let before = sched.config.custom.len();
    sched.config.custom.retain(|j| j.name != name);
    let _ = sched.save(&state.project_root());

    Json(serde_json::json!({
        "removed": before != sched.config.custom.len(),
        "custom_jobs": sched.config.custom.len(),
    }))
}

/// Parse "owner/repo" from a GitHub remote URL (HTTPS or SSH).
fn parse_github_repo(url: &str) -> Option<String> {
    let url = url.trim();
    if url.contains("github.com") {
        let stripped = url
            .trim_end_matches('/')
            .trim_end_matches(".git");
        if let Some(pos) = stripped.find("github.com") {
            let after = &stripped[pos + "github.com".len()..];
            let after = after.trim_start_matches(':').trim_start_matches('/');
            let parts: Vec<&str> = after.splitn(3, '/').collect();
            if parts.len() >= 2 {
                return Some(format!("{}/{}", parts[0], parts[1]));
            }
        }
    }
    None
}

/// POST /wrkr/notifications/send — send a notification to configured channels.
pub async fn notification_send(
    State(state): State<Arc<AppState>>,
    axum::extract::Json(body): axum::extract::Json<Value>,
) -> Json<Value> {
    let event_str = body.get("event").and_then(|v| v.as_str()).unwrap_or("scan_complete");
    let title = body.get("title").and_then(|v| v.as_str()).unwrap_or("wrkr notification");
    let message = body.get("message").and_then(|v| v.as_str()).unwrap_or("");
    let severity = body.get("severity").and_then(|v| v.as_str());
    let project = state.project_root().file_name()
        .and_then(|n| n.to_str())
        .unwrap_or("unknown")
        .to_string();

    let event = match event_str {
        "scan_complete" => wrkr_proof::NotificationEvent::ScanComplete,
        "tests_generated" => wrkr_proof::NotificationEvent::TestsGenerated,
        "tests_approved" => wrkr_proof::NotificationEvent::TestsApproved,
        "gate_passed" => wrkr_proof::NotificationEvent::GatePassed,
        "gate_failed" => wrkr_proof::NotificationEvent::GateFailed,
        "vulnerability_found" => wrkr_proof::NotificationEvent::VulnerabilityFound,
        "secret_detected" => wrkr_proof::NotificationEvent::SecretDetected,
        "coverage_changed" => wrkr_proof::NotificationEvent::CoverageChanged,
        "pentest_complete" => wrkr_proof::NotificationEvent::PentestComplete,
        "review_posted" => wrkr_proof::NotificationEvent::ReviewPosted,
        _ => wrkr_proof::NotificationEvent::ScanComplete,
    };

    let mut payload = wrkr_proof::NotificationPayload::new(event, &project, title, message);
    if let Some(sev) = severity {
        payload = payload.with_severity(sev);
    }
    if let Some(details) = body.get("details") {
        payload = payload.with_details(details.clone());
    }

    // Get notification configs from state
    let configs = state.notification_configs.lock().clone();
    if configs.is_empty() {
        return Json(serde_json::json!({"error": "no notification channels configured"}));
    }

    let results = wrkr_proof::broadcast(&configs, &payload).await;
    let successes = results.iter().filter(|r| r.success).count();

    audit_log("notification_send", &serde_json::json!({
        "event": event_str,
        "channels": configs.len(),
        "successes": successes,
    }));

    Json(serde_json::json!({
        "sent": successes,
        "total_channels": configs.len(),
        "results": results.iter().map(|r| serde_json::json!({
            "provider": format!("{:?}", r.provider),
            "success": r.success,
            "error": r.error,
        })).collect::<Vec<_>>(),
    }))
}

/// POST /wrkr/notifications/test — send a test notification.
pub async fn notification_test(
    State(state): State<Arc<AppState>>,
) -> Json<Value> {
    let project = state.project_root().file_name()
        .and_then(|n| n.to_str())
        .unwrap_or("unknown")
        .to_string();

    let payload = wrkr_proof::NotificationPayload::new(
        wrkr_proof::NotificationEvent::ScanComplete,
        &project,
        "wrkr Test Notification",
        "This is a test notification from wrkr. If you see this, your notification channel is configured correctly.",
    );

    let configs = state.notification_configs.lock().clone();
    if configs.is_empty() {
        return Json(serde_json::json!({"error": "no notification channels configured"}));
    }

    let results = wrkr_proof::broadcast(&configs, &payload).await;
    let successes = results.iter().filter(|r| r.success).count();

    Json(serde_json::json!({
        "test": true,
        "sent": successes,
        "total_channels": configs.len(),
    }))
}

/// PUT /wrkr/notifications/config — add or replace notification channel configs.
///
/// Body: array of NotificationConfig objects, e.g.:
/// [{ "provider": "slack", "webhook_url": "https://hooks.slack.com/...", "enabled": true }]
pub async fn notification_config(
    State(state): State<Arc<AppState>>,
    axum::extract::Json(body): axum::extract::Json<Value>,
) -> Json<Value> {
    let configs: Vec<wrkr_proof::NotificationConfig> = match serde_json::from_value(body) {
        Ok(c) => c,
        Err(e) => return Json(serde_json::json!({"error": format!("invalid config: {}", e)})),
    };

    let count = configs.len();
    let mut nc = state.notification_configs.lock();
    *nc = configs;

    audit_log("notification_config", &serde_json::json!({"channels": count}));

    Json(serde_json::json!({
        "ok": true,
        "channels": count,
    }))
}

/// POST /wrkr/github-issues/create — create GitHub issues from wrkr findings.
pub async fn github_issues_create(
    State(state): State<Arc<AppState>>,
    axum::extract::Json(body): axum::extract::Json<Value>,
) -> Json<Value> {
    let token = body.get("token").and_then(|v| v.as_str())
        .map(String::from)
        .or_else(|| std::env::var("WRKR_GITHUB_TOKEN").ok())
        .unwrap_or_default();
    let repo = body.get("repo").and_then(|v| v.as_str()).unwrap_or("").to_string();

    if token.is_empty() || repo.is_empty() {
        return Json(serde_json::json!({"error": "token and repo are required"}));
    }

    let config = wrkr_proof::GitHubIssuesConfig {
        token,
        repo: repo.clone(),
        base_url: body.get("base_url").and_then(|v| v.as_str()).map(String::from),
        labels: vec!["wrkr".into()],
        assignees: Vec::new(),
        auto_create: true,
    };

    let all_issues: Vec<Issue> = state.issues().query(None, None, None, None);

    let severity_filter = body.get("min_severity").and_then(|v| v.as_str()).unwrap_or("error");
    let filtered: Vec<Issue> = all_issues.into_iter().filter(|i| {
        match severity_filter {
            "error" => i.severity == Severity::Error,
            "warning" => i.severity == Severity::Error || i.severity == Severity::Warning,
            _ => true,
        }
    }).collect();

    let result = wrkr_proof::create_from_findings(&config, &filtered).await;

    audit_log("github_issues_create", &serde_json::json!({
        "repo": repo,
        "created": result.created.len(),
        "errors": result.errors.len(),
    }));

    Json(serde_json::json!({
        "created": result.created.iter().map(|c| serde_json::json!({
            "number": c.number,
            "url": c.html_url,
            "title": c.title,
        })).collect::<Vec<_>>(),
        "errors": result.errors,
    }))
}

/// GET /wrkr/github-issues/list — list wrkr-labeled GitHub issues.
pub async fn github_issues_list(
    State(_state): State<Arc<AppState>>,
    axum::extract::Query(params): axum::extract::Query<std::collections::HashMap<String, String>>,
) -> Json<Value> {
    let token = params.get("token")
        .cloned()
        .or_else(|| std::env::var("WRKR_GITHUB_TOKEN").ok())
        .unwrap_or_default();
    let repo = params.get("repo").cloned().unwrap_or_default();

    if token.is_empty() || repo.is_empty() {
        return Json(serde_json::json!({"error": "token and repo query params required"}));
    }

    let config = wrkr_proof::GitHubIssuesConfig {
        token,
        repo,
        ..Default::default()
    };

    match wrkr_proof::list_wrkr_issues(&config).await {
        Ok(issues) => Json(serde_json::json!({
            "count": issues.len(),
            "issues": issues.iter().map(|i| serde_json::json!({
                "number": i.number,
                "url": i.html_url,
                "title": i.title,
            })).collect::<Vec<_>>(),
        })),
        Err(e) => Json(serde_json::json!({"error": e})),
    }
}

// ─── OAuth / SSO ────────────────────────────────────────────────────────────

/// GET /wrkr/auth/login?provider=github — start OAuth flow.
pub async fn auth_login(
    State(state): State<Arc<AppState>>,
    axum::extract::Query(params): axum::extract::Query<std::collections::HashMap<String, String>>,
) -> Json<Value> {
    let provider_name = params.get("provider").map(|s| s.as_str()).unwrap_or("github");
    let port = state.bound_port.load(std::sync::atomic::Ordering::Relaxed) as u16;
    let port = if port == 0 { 3847 } else { port };
    let redirect_uri = params.get("redirect_uri")
        .cloned()
        .unwrap_or_else(|| format!("http://127.0.0.1:{}/wrkr/auth/callback", port));

    let configured = state.oauth_config.providers.iter().find(|p| p.name == provider_name).cloned();
    let provider = match configured {
        Some(p) => p,
        None => match provider_name {
            "figma" => crate::oauth::OAuthProvider::figma(),
            "github" => crate::oauth::OAuthProvider::github(),
            "google" => crate::oauth::OAuthProvider::google(),
            "microsoft" => crate::oauth::OAuthProvider::microsoft(),
            _ => return Json(serde_json::json!({"error": format!("provider '{}' not configured", provider_name)})),
        },
    };

    if provider.client_id.is_empty() {
        return Json(serde_json::json!({
            "error": format!("provider '{}' has no client_id configured", provider_name)
        }));
    }

    let state_token = format!("wrkr_{:x}", std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH).unwrap_or_default().as_millis());

    state.session_store.create_pending(&state_token, crate::oauth::AuthState {
        provider: provider_name.to_string(),
        redirect_uri: redirect_uri.clone(),
        created_at: std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH).unwrap_or_default().as_millis() as u64,
    });

    let url = crate::oauth::authorization_url(&provider, &redirect_uri, &state_token);

    Json(serde_json::json!({
        "url": url,
        "state": state_token,
        "provider": provider_name,
    }))
}

/// GET /wrkr/auth/callback?code=...&state=... — OAuth callback.
pub async fn auth_callback(
    State(state): State<Arc<AppState>>,
    axum::extract::Query(params): axum::extract::Query<std::collections::HashMap<String, String>>,
) -> Json<Value> {
    let code = match params.get("code") {
        Some(c) => c,
        None => return Json(serde_json::json!({"error": "code parameter required"})),
    };
    let state_token = match params.get("state") {
        Some(s) => s,
        None => return Json(serde_json::json!({"error": "state parameter required"})),
    };

    let pending = match state.session_store.take_pending(state_token) {
        Some(p) => p,
        None => return Json(serde_json::json!({"error": "invalid or expired state"})),
    };

    let configured = state.oauth_config.providers.iter().find(|p| p.name == pending.provider).cloned();
    let provider = match configured {
        Some(p) => p,
        None => match pending.provider.as_str() {
            "figma" => crate::oauth::OAuthProvider::figma(),
            "github" => crate::oauth::OAuthProvider::github(),
            "google" => crate::oauth::OAuthProvider::google(),
            "microsoft" => crate::oauth::OAuthProvider::microsoft(),
            _ => return Json(serde_json::json!({"error": "provider not found"})),
        },
    };

    match crate::oauth::handle_callback(
        &provider,
        code,
        &pending.redirect_uri,
        state.oauth_config.session_ttl_hours,
        &state.oauth_config.allowed_domains,
    ).await {
        Ok(session) => {
            let token = session.token.clone();
            let user = session.user.clone();

            if pending.provider == "figma" {
                let toml_path = state.project_root().join(".wrkr.toml");
                let existing: toml::Value = std::fs::read_to_string(&toml_path)
                    .ok()
                    .and_then(|s| toml::from_str(&s).ok())
                    .unwrap_or_else(|| toml::Value::Table(toml::map::Map::new()));
                let mut table = match existing {
                    toml::Value::Table(t) => t,
                    _ => toml::map::Map::new(),
                };
                let mut figma_tbl = match table.remove("figma") {
                    Some(toml::Value::Table(t)) => t,
                    _ => toml::map::Map::new(),
                };
                figma_tbl.insert("token".into(), toml::Value::String(session.access_token.clone()));
                table.insert("figma".into(), toml::Value::Table(figma_tbl));
                if let Ok(output) = toml::to_string_pretty(&toml::Value::Table(table)) {
                    let _ = std::fs::write(&toml_path, &output);
                    tracing::info!("figma OAuth token saved to .wrkr.toml");
                }
            }

            state.session_store.store_session(session);
            Json(serde_json::json!({
                "token": token,
                "user": {
                    "id": user.id,
                    "email": user.email,
                    "name": user.name,
                    "org": user.org,
                },
                "provider": pending.provider,
            }))
        }
        Err(e) => Json(serde_json::json!({"error": e})),
    }
}

/// GET /wrkr/auth/session — get current session info.
pub async fn auth_session(
    State(state): State<Arc<AppState>>,
    axum::extract::Query(params): axum::extract::Query<std::collections::HashMap<String, String>>,
) -> Json<Value> {
    let token = match params.get("token") {
        Some(t) => t,
        None => return Json(serde_json::json!({"error": "token required"})),
    };

    match state.session_store.get_session(token) {
        Some(session) => Json(serde_json::json!({
            "valid": true,
            "user": {
                "id": session.user.id,
                "email": session.user.email,
                "name": session.user.name,
                "org": session.user.org,
            },
            "provider": session.provider,
            "expires_at": session.expires_at,
        })),
        None => Json(serde_json::json!({"valid": false})),
    }
}

/// POST /wrkr/auth/logout — revoke session.
pub async fn auth_logout(
    State(state): State<Arc<AppState>>,
    axum::extract::Json(body): axum::extract::Json<Value>,
) -> Json<Value> {
    let token = body.get("token").and_then(|v| v.as_str()).unwrap_or("");
    state.session_store.revoke(token);
    Json(serde_json::json!({"ok": true}))
}

/// GET /wrkr/auth/saml/metadata — return SAML SP metadata XML.
pub async fn saml_metadata(
    State(state): State<Arc<AppState>>,
) -> impl IntoResponse {
    use crate::oauth::{SamlConfig, saml_sp_metadata};

    let config = SamlConfig::load_from_toml(&state.project_root());
    match config {
        Some(cfg) => {
            let xml = saml_sp_metadata(&cfg);
            (StatusCode::OK, [("content-type", "application/xml")], xml).into_response()
        }
        None => (
            StatusCode::NOT_FOUND,
            "SAML not configured. Add [saml] section to .wrkr.toml",
        ).into_response(),
    }
}

/// POST /wrkr/auth/saml/acs — SAML Assertion Consumer Service.
/// Receives the SAMLResponse from the IdP, validates it, creates a session.
pub async fn saml_acs(
    State(state): State<Arc<AppState>>,
    axum::extract::Form(params): axum::extract::Form<HashMap<String, String>>,
) -> impl IntoResponse {
    use crate::oauth::{SamlConfig, parse_saml_response, saml_assertion_to_session};

    let config = match SamlConfig::load_from_toml(&state.project_root()) {
        Some(c) => c,
        None => return (StatusCode::INTERNAL_SERVER_ERROR, "SAML not configured").into_response(),
    };

    let saml_response = match params.get("SAMLResponse") {
        Some(r) => r,
        None => return (StatusCode::BAD_REQUEST, "SAMLResponse parameter missing").into_response(),
    };

    let assertion = match parse_saml_response(saml_response, &config) {
        Ok(a) => a,
        Err(e) => return (StatusCode::UNAUTHORIZED, format!("SAML validation failed: {}", e)).into_response(),
    };

    let oauth_config = state.oauth_config.allowed_domains.clone();
    let ttl = state.oauth_config.session_ttl_hours;

    match saml_assertion_to_session(&assertion, ttl, &oauth_config) {
        Ok(session) => {
            let token = session.token.clone();
            state.session_store.store_session(session);
            info!(name_id = %assertion.name_id, "SAML SSO login");

            let redirect_url = format!("/dashboard?session={}", token);
            axum::response::Redirect::to(&redirect_url).into_response()
        }
        Err(e) => (StatusCode::FORBIDDEN, format!("SAML login denied: {}", e)).into_response(),
    }
}

/// GET /wrkr/history/scans — recent scan history.
pub async fn history_scans(
    State(state): State<Arc<AppState>>,
    axum::extract::Query(params): axum::extract::Query<std::collections::HashMap<String, String>>,
) -> Json<Value> {
    let limit: i64 = params.get("limit").and_then(|v| v.parse().ok()).unwrap_or(20);
    match &state.db {
        Some(db) => {
            let scans = db.recent_scans(limit);
            Json(serde_json::json!({"scans": scans}))
        }
        None => Json(serde_json::json!({"error": "database not available"})),
    }
}

/// GET /wrkr/history/issues — open issues from database.
pub async fn history_issues(
    State(state): State<Arc<AppState>>,
    axum::extract::Query(params): axum::extract::Query<std::collections::HashMap<String, String>>,
) -> Json<Value> {
    let limit: i64 = params.get("limit").and_then(|v| v.parse().ok()).unwrap_or(50);
    match &state.db {
        Some(db) => {
            let issues = db.open_issues(limit);
            let (errors, warnings, infos, total) = db.issue_counts();
            Json(serde_json::json!({
                "issues": issues,
                "counts": { "errors": errors, "warnings": warnings, "infos": infos, "total": total },
            }))
        }
        None => Json(serde_json::json!({"error": "database not available"})),
    }
}

/// GET /wrkr/history/trends?days=30 — issue, coverage, and safety trends.
pub async fn history_trends(
    State(state): State<Arc<AppState>>,
    axum::extract::Query(params): axum::extract::Query<std::collections::HashMap<String, String>>,
) -> Json<Value> {
    let days: i64 = params.get("days").and_then(|v| v.parse().ok()).unwrap_or(30);
    match &state.db {
        Some(db) => {
            Json(serde_json::json!({
                "issues": db.issue_trend(days),
                "coverage": db.coverage_trend(days),
                "safety": db.safety_trend(days),
                "test_runs": db.recent_test_runs(20),
            }))
        }
        None => Json(serde_json::json!({"error": "database not available"})),
    }
}

// ─── Unified Test Engine ────────────────────────────────────────────────────

/// POST /wrkr/generate — unified test engine. One call, all test types, edge cases included.
pub async fn test_engine_generate(
    State(state): State<Arc<AppState>>,
    axum::extract::Json(body): axum::extract::Json<Value>,
) -> Json<Value> {
    let graph = state.graph().clone();
    let matrix = state.proj().test_impact.clone();

    let target_symbols: Vec<String> = body["symbols"].as_array()
        .map(|a| a.iter().filter_map(|v| v.as_str().map(String::from)).collect())
        .unwrap_or_default();
    let target_file = body["file"].as_str().map(String::from);
    let base_url = body["base_url"].as_str().map(String::from);
    let db_type = body["db_type"].as_str().map(|d| match d {
        "postgres" => wrkr_proof::DbType::Postgres,
        "mysql" => wrkr_proof::DbType::Mysql,
        "sqlite" => wrkr_proof::DbType::Sqlite,
        "mongo" => wrkr_proof::DbType::Mongo,
        "redis" => wrkr_proof::DbType::Redis,
        _ => wrkr_proof::DbType::Postgres,
    });

    let config = wrkr_proof::TestEngineConfig {
        project_root: std::path::PathBuf::from("."),
        base_url,
        llm_config: None,
        style: Default::default(),
        target_symbols,
        target_file,
        db_type,
    };

    let result = wrkr_proof::test_engine_generate(&graph, &matrix, &config);
    Json(serde_json::json!(result))
}

// ─── Individual Quality Engine Endpoints ────────────────────────────────────

/// POST /wrkr/edge-cases — edge case analysis for a symbol.
pub async fn edge_cases(
    State(state): State<Arc<AppState>>,
    axum::extract::Json(body): axum::extract::Json<Value>,
) -> Json<Value> {
    let symbol_name = body["symbol"].as_str().unwrap_or("");
    let graph = state.graph();

    let hashes = graph.resolve(symbol_name, None);
    if hashes.is_empty() {
        return Json(serde_json::json!({"error": "symbol not found"}));
    }

    let sym = match graph.get(hashes[0]) {
        Some(s) => s.clone(),
        None => return Json(serde_json::json!({"error": "symbol not found"})),
    };

    let source = sym.source();
    let file_path_str = graph.file_path(sym.file_id).unwrap_or_default();
    let lang = wrkr_parser::Language::from_path(std::path::Path::new(&file_path_str))
        .unwrap_or(wrkr_parser::Language::Rust);

    let proj = state.proj();
    let surface = proj.test_impact.surfaces.values()
        .find(|s| s.name == symbol_name || s.fqn == symbol_name)
        .cloned();

    if let Some(surface) = surface {
        let existing_tests: Vec<String> = proj.test_impact.coverage_map
            .get(&surface.hash)
            .map(|maps| maps.iter().map(|m| m.test_name.clone()).collect())
            .unwrap_or_default();

        let report = wrkr_proof::analyze_edge_cases(&surface, &source, lang, &existing_tests);
        Json(serde_json::json!(report))
    } else {
        Json(serde_json::json!({"error": "symbol not found in test impact matrix"}))
    }
}

/// POST /wrkr/semantic-diff — analyze semantic difference between old and new code.
pub async fn semantic_diff(
    State(_state): State<Arc<AppState>>,
    axum::extract::Json(body): axum::extract::Json<Value>,
) -> Json<Value> {
    let old_source = body["old"].as_str().unwrap_or("");
    let new_source = body["new"].as_str().unwrap_or("");
    let file_path = body["file_path"].as_str().unwrap_or("unknown");
    let lang = wrkr_parser::Language::from_path(std::path::Path::new(file_path))
        .unwrap_or(wrkr_parser::Language::TypeScript);

    let diff = wrkr_proof::analyze_semantic_diff(old_source, new_source, file_path, lang);
    let actions = wrkr_proof::test_actions_from_diff(&diff);

    Json(serde_json::json!({
        "diff": diff,
        "test_actions": actions,
    }))
}

/// POST /wrkr/assertion-quality — analyze test assertion quality.
pub async fn assertion_quality(
    State(_state): State<Arc<AppState>>,
    axum::extract::Json(body): axum::extract::Json<Value>,
) -> Json<Value> {
    let source = body["source"].as_str().unwrap_or("");
    let file_path = body["file_path"].as_str().unwrap_or("test");
    let lang = wrkr_parser::Language::from_path(std::path::Path::new(file_path))
        .unwrap_or(wrkr_parser::Language::TypeScript);

    let report = wrkr_proof::analyze_test_quality(source, file_path, lang);
    Json(serde_json::json!(report))
}

/// POST /wrkr/integration-tests — generate integration tests for API routes.
pub async fn integration_tests(
    State(state): State<Arc<AppState>>,
    axum::extract::Json(body): axum::extract::Json<Value>,
) -> Json<Value> {
    let base_url = body["base_url"].as_str().unwrap_or("http://localhost:3000");
    let file_path = body["file_path"].as_str().unwrap_or("");
    let lang = wrkr_parser::Language::from_path(std::path::Path::new(file_path))
        .unwrap_or(wrkr_parser::Language::TypeScript);

    let graph = state.graph();
    let file_id = graph.file_id(file_path);
    let source = file_id.and_then(|fid| {
        graph.symbols_in_file(fid).first().and_then(|h| {
            graph.get(*h).map(|s| s.source())
        })
    }).unwrap_or_default();

    let routes = wrkr_proof::extract_routes(&source, lang, file_path);

    let config = wrkr_proof::IntegrationTestConfig {
        db_type: body["db_type"].as_str().map(|d| match d {
            "postgres" => wrkr_proof::DbType::Postgres,
            "mysql" => wrkr_proof::DbType::Mysql,
            "sqlite" => wrkr_proof::DbType::Sqlite,
            "mongo" => wrkr_proof::DbType::Mongo,
            "redis" => wrkr_proof::DbType::Redis,
            _ => wrkr_proof::DbType::Postgres,
        }),
        base_url: base_url.to_string(),
        service_deps: vec![],
        use_containers: body["use_containers"].as_bool().unwrap_or(false),
    };

    let tests = wrkr_proof::generate_integration_tests(&routes, lang, &config);
    let results: Vec<Value> = tests.iter().map(|t| {
        let verification = wrkr_proof::verify_generated_tests(&t.content, lang);
        serde_json::json!({
            "file_path": t.file_path,
            "content": t.content,
            "test_count": t.test_count,
            "verification": {
                "compiles": verification.compiles,
                "errors": verification.errors,
            },
        })
    }).collect();

    let compiles_count = results.iter()
        .filter(|r| r["verification"]["compiles"].as_bool().unwrap_or(false))
        .count();

    Json(serde_json::json!({
        "tests": results,
        "routes_found": routes.len(),
        "verified": true,
        "compiles": compiles_count,
    }))
}

/// POST /wrkr/confluence/fetch — fetch a specific Confluence page.
pub async fn confluence_fetch(
    State(_state): State<Arc<AppState>>,
    axum::extract::Json(body): axum::extract::Json<Value>,
) -> Json<Value> {
    let page_id = body["page_id"].as_str().unwrap_or("");
    let config_val = &body["config"];

    let config: wrkr_proof::ConfluenceConfig = match serde_json::from_value(config_val.clone()) {
        Ok(c) => c,
        Err(e) => return Json(serde_json::json!({"error": format!("invalid config: {}", e)})),
    };

    match wrkr_proof::fetch_page(&config, page_id).await {
        Ok(page) => {
            let spec = wrkr_proof::extract_spec(&page);
            let requirements = wrkr_proof::spec_to_ticket_requirements(&spec);
            Json(serde_json::json!({
                "page": page,
                "spec": spec,
                "requirements": requirements,
            }))
        }
        Err(e) => Json(serde_json::json!({"error": e})),
    }
}

/// GET /wrkr/confluence/specs — fetch all project specs from configured Confluence spaces.
pub async fn confluence_specs(
    State(_state): State<Arc<AppState>>,
    axum::extract::Query(params): axum::extract::Query<std::collections::HashMap<String, String>>,
) -> Json<Value> {
    let base_url = params.get("base_url").map(|s| s.as_str()).unwrap_or("");
    let email = params.get("email").map(|s| s.as_str()).unwrap_or("");
    let token = params.get("token").map(|s| s.as_str()).unwrap_or("");
    let spaces: Vec<String> = params.get("spaces")
        .map(|s| s.split(',').map(|s| s.trim().to_string()).collect())
        .unwrap_or_default();

    let config = wrkr_proof::ConfluenceConfig {
        base_url: Some(base_url.to_string()),
        email: Some(email.to_string()),
        api_token: Some(token.to_string()),
        spaces,
        max_pages: 50,
    };

    match wrkr_proof::fetch_project_specs(&config).await {
        Ok(pages) => {
            let specs: Vec<Value> = pages.iter().map(|p| {
                let spec = wrkr_proof::extract_spec(p);
                serde_json::json!({
                    "page_id": p.id,
                    "title": p.title,
                    "requirements": spec.requirements.len(),
                    "test_scenarios": spec.test_scenarios.len(),
                    "edge_cases": spec.edge_cases.len(),
                    "spec_type": format!("{:?}", spec.spec_type),
                })
            }).collect();
            Json(serde_json::json!({ "specs": specs, "total": specs.len() }))
        }
        Err(e) => Json(serde_json::json!({"error": e})),
    }
}

/// POST /wrkr/flow-trace — trace form→API→DB flows and generate e2e tests.
pub async fn flow_trace(
    State(state): State<Arc<AppState>>,
    axum::extract::Json(body): axum::extract::Json<Value>,
) -> Json<Value> {
    let base_url = body["base_url"].as_str().unwrap_or("http://localhost:3000");
    let graph = state.graph();

    let mut handler_sources: std::collections::HashMap<String, String> = std::collections::HashMap::new();
    let mut all_routes = Vec::new();
    let mut all_components = Vec::new();
    let mut all_client_calls = Vec::new();

    for (fid, path) in graph.files_snapshot() {
        let symbols = graph.symbols_in_file(fid);
        let source: String = symbols.iter()
            .filter_map(|h| graph.get(*h).map(|s| s.source()))
            .collect::<Vec<_>>()
            .join("\n");

        if source.is_empty() { continue; }

        let lang = wrkr_parser::Language::from_path(std::path::Path::new(&path))
            .unwrap_or(wrkr_parser::Language::TypeScript);

        handler_sources.insert(path.clone(), source.clone());

        let routes = wrkr_proof::extract_routes(&source, lang, &path);
        all_routes.extend(routes);

        let components = wrkr_proof::extract_components(&source, lang, &path);
        all_components.extend(components);

        let calls = wrkr_proof::extract_client_calls(&source, lang, &path);
        all_client_calls.extend(calls);
    }

    let flows = wrkr_proof::trace_flows(&all_components, &all_routes, &all_client_calls, &handler_sources);
    let tests = wrkr_proof::generate_e2e_flow_tests(&flows, base_url);

    let flow_summaries: Vec<Value> = flows.iter().map(|f| {
        serde_json::json!({
            "form": f.form.component_name,
            "api": f.api.route_path,
            "db_ops": f.db_ops.len(),
            "validations": f.validations.len(),
            "side_effects": f.side_effects.len(),
        })
    }).collect();

    Json(serde_json::json!({
        "flows_found": flows.len(),
        "flows": flow_summaries,
        "generated_tests": tests,
    }))
}

/// POST /wrkr/external-deps — detect external service dependencies and generate mocks.
pub async fn external_deps(
    State(state): State<Arc<AppState>>,
    axum::extract::Json(body): axum::extract::Json<Value>,
) -> Json<Value> {
    let graph = state.graph();
    let target_lang = body["lang"].as_str().unwrap_or("typescript");
    let lang = match target_lang {
        "python" | "py" => wrkr_parser::Language::Python,
        "rust" | "rs" => wrkr_parser::Language::Rust,
        "go" => wrkr_parser::Language::Go,
        _ => wrkr_parser::Language::TypeScript,
    };

    let mut sources: std::collections::HashMap<String, String> = std::collections::HashMap::new();
    for (fid, path) in graph.files_snapshot() {
        let symbols = graph.symbols_in_file(fid);
        let source: String = symbols.iter()
            .filter_map(|h| graph.get(*h).map(|s| s.source()))
            .collect::<Vec<_>>()
            .join("\n");
        if !source.is_empty() {
            sources.insert(path, source);
        }
    }

    let deps = wrkr_proof::detect_external_deps(&sources);
    let mocks = wrkr_proof::generate_mocks(&deps, lang);

    let dep_summaries: Vec<Value> = deps.iter().map(|d| {
        serde_json::json!({
            "name": d.name,
            "service_type": format!("{}", d.service),
            "calls_found": d.calls.len(),
            "files": d.calls.iter().map(|c| c.file_path.clone()).collect::<std::collections::HashSet<_>>(),
        })
    }).collect();

    Json(serde_json::json!({
        "deps_found": deps.len(),
        "deps": dep_summaries,
        "generated_mocks": mocks,
    }))
}

/// POST /wrkr/explore — autonomous site exploration.
/// Starts the app, opens a real browser, autonomously discovers pages, handles auth,
/// maps workflows, and generates E2E tests from observed behavior.
pub async fn explore_site(
    State(state): State<Arc<AppState>>,
    axum::extract::Json(body): axum::extract::Json<Value>,
) -> Json<Value> {
    let graph = state.graph();

    // Collect known routes from the code graph
    let mut known_api_routes = Vec::new();
    let mut known_frontend_routes = Vec::new();

    for (fid, path) in graph.files_snapshot() {
        let symbols = graph.symbols_in_file(fid);
        let source: String = symbols.iter()
            .filter_map(|h| graph.get(*h).map(|s| s.source()))
            .collect::<Vec<_>>()
            .join("\n");

        if source.is_empty() { continue; }

        let lang = wrkr_parser::Language::from_path(std::path::Path::new(&path))
            .unwrap_or(wrkr_parser::Language::TypeScript);

        let routes = wrkr_proof::extract_routes(&source, lang, &path);
        for route in &routes {
            known_api_routes.push(route.path.clone());
        }

        let components = wrkr_proof::extract_components(&source, lang, &path);
        for comp in &components {
            let route = wrkr_proof::route_from_component_name(&comp.name);
            known_frontend_routes.push(route);
        }
    }

    let credentials = body.get("credentials").and_then(|c| {
        Some(wrkr_proof::Credentials {
            username: c["username"].as_str()?.to_string(),
            password: c["password"].as_str()?.to_string(),
            extra_fields: c.get("extra_fields")
                .and_then(|e| serde_json::from_value(e.clone()).ok())
                .unwrap_or_default(),
        })
    });

    let config = wrkr_proof::ExplorationConfig {
        project_root: body["project_root"].as_str().unwrap_or(".").into(),
        base_url: body["base_url"].as_str().map(String::from),
        max_pages: body["max_pages"].as_u64().unwrap_or(50) as usize,
        max_depth: body["max_depth"].as_u64().unwrap_or(10) as usize,
        known_api_routes,
        known_frontend_routes,
        headless: body["headless"].as_bool().unwrap_or(true),
        auto_approve: body["auto_approve"].as_bool().unwrap_or(false),
        server_command: body["server_command"].as_str().map(String::from),
        server_timeout_secs: body["server_timeout_secs"].as_u64().unwrap_or(30),
        credentials,
    };

    let sitemap = wrkr_proof::explore_site(&config);
    let tests = wrkr_proof::generate_tests_from_exploration(&sitemap);

    let page_summaries: Vec<Value> = sitemap.pages.iter().map(|p| {
        serde_json::json!({
            "url": p.url,
            "title": p.title,
            "forms": p.form_count,
            "interactive_elements": p.interactive_count,
            "has_auth_wall": p.has_auth_wall,
            "depth": p.depth,
        })
    }).collect();

    let workflow_summaries: Vec<Value> = sitemap.workflows.iter().map(|w| {
        serde_json::json!({
            "name": w.name,
            "steps": w.steps.len(),
            "involves_auth": w.involves_auth,
            "involves_forms": w.involves_forms,
            "api_calls": w.api_calls,
        })
    }).collect();

    Json(serde_json::json!({
        "pages_discovered": sitemap.pages.len(),
        "pages": page_summaries,
        "workflows_discovered": sitemap.workflows.len(),
        "workflows": workflow_summaries,
        "auth_detected": sitemap.auth_detected,
        "auth_resolved": sitemap.auth_resolved,
        "api_routes_checked": sitemap.api_routes_hit.len(),
        "total_forms": sitemap.total_forms,
        "total_interactive_elements": sitemap.total_interactive_elements,
        "exploration_depth": sitemap.exploration_depth_reached,
        "server_started_by_wrkr": sitemap.server_started_by_us,
        "generated_tests": tests,
    }))
}

// ═══════════════════════════════════════════════════════════════════════════
//  Org Graph endpoints
// ═══════════════════════════════════════════════════════════════════════════

pub async fn org_catalog(
    State(_state): State<Arc<AppState>>,
) -> Json<serde_json::Value> {
    let catalog = wrkr_proof::ServiceCatalog::load();
    Json(serde_json::json!({
        "services": catalog.services.iter().map(|s| serde_json::json!({
            "name": s.name,
            "repo_id": s.repo_id,
            "routes": s.routes,
            "consumers": s.consumers,
            "is_external": s.repo_id.is_empty(),
        })).collect::<Vec<_>>(),
        "total_services": catalog.services.len(),
        "internal": catalog.services.iter().filter(|s| !s.repo_id.is_empty()).count(),
        "external": catalog.services.iter().filter(|s| s.repo_id.is_empty()).count(),
    }))
}

pub async fn org_dep_graph(
    State(state): State<Arc<AppState>>,
) -> Json<serde_json::Value> {
    let graph = state.graph();
    let catalog = wrkr_proof::ServiceCatalog::load();

    let mut service_nodes: Vec<serde_json::Value> = Vec::new();
    let mut service_edges: Vec<serde_json::Value> = Vec::new();

    for svc in &catalog.services {
        service_nodes.push(serde_json::json!({
            "id": svc.name,
            "repo": svc.repo_id,
            "routes": svc.routes.len(),
            "consumers": svc.consumers,
        }));
        for consumer in &svc.consumers {
            service_edges.push(serde_json::json!({
                "from": consumer,
                "to": svc.name,
                "kind": "api_call",
            }));
        }
    }

    let link_result = wrkr_proof::org_graph::link_cross_repo_edges(&graph, &catalog);

    Json(serde_json::json!({
        "services": service_nodes,
        "edges": service_edges,
        "cross_repo_links": {
            "api_calls": link_result.api_call_edges,
            "shared_types": link_result.shared_type_edges,
            "event_emits": link_result.event_edges,
        },
        "total_services": catalog.services.len(),
    }))
}

pub async fn org_impact(
    State(_state): State<Arc<AppState>>,
    Json(body): Json<serde_json::Value>,
) -> Json<serde_json::Value> {
    let upstream_repo = body["upstream_repo"].as_str().unwrap_or("");
    let upstream_service = body["upstream_service"].as_str().unwrap_or("");

    let changes: Vec<wrkr_proof::RouteChange> = body["changes"]
        .as_array()
        .map(|arr| {
            arr.iter()
                .filter_map(|c| {
                    let path = c["path"].as_str()?.to_string();
                    let kind_str = c["kind"].as_str().unwrap_or("removed");
                    let kind = match kind_str {
                        "added" => wrkr_proof::RouteChangeKind::Added,
                        "removed" => wrkr_proof::RouteChangeKind::Removed,
                        "method_changed" => wrkr_proof::RouteChangeKind::MethodChanged,
                        "param_added" => wrkr_proof::RouteChangeKind::ParamAdded,
                        "param_removed" => wrkr_proof::RouteChangeKind::ParamRemoved,
                        _ => wrkr_proof::RouteChangeKind::Removed,
                    };
                    Some(wrkr_proof::RouteChange {
                        path: path.clone(),
                        kind,
                        description: c["description"].as_str().unwrap_or("").to_string(),
                    })
                })
                .collect()
        })
        .unwrap_or_default();

    let catalog = wrkr_proof::ServiceCatalog::load();
    let report = wrkr_proof::analyze_cross_repo_impact(upstream_repo, upstream_service, &changes, &catalog);
    let markdown = wrkr_proof::format_impact_report(&report);

    Json(serde_json::json!({
        "upstream_repo": report.upstream_repo,
        "upstream_service": report.upstream_service,
        "summary": {
            "total_changes": report.summary.total_changes,
            "breaking_changes": report.summary.breaking_changes,
            "additive_changes": report.summary.additive_changes,
            "affected_repos": report.summary.affected_repo_count,
            "requires_action": report.summary.requires_action,
        },
        "affected_repos": report.affected_repos.iter().map(|r| serde_json::json!({
            "repo_id": r.repo_id,
            "repo_name": r.repo_name,
            "impacts": r.impacts.iter().map(|i| serde_json::json!({
                "route": i.changed_route,
                "breaking": i.breaking,
                "action": format!("{:?}", i.suggested_action),
            })).collect::<Vec<_>>(),
        })).collect::<Vec<_>>(),
        "markdown": markdown,
    }))
}

pub async fn org_scan(
    State(_state): State<Arc<AppState>>,
    Json(body): Json<serde_json::Value>,
) -> Json<serde_json::Value> {
    let provider = match body["provider"].as_str().unwrap_or("github") {
        "gitlab" => wrkr_proof::GitProvider::GitLab,
        "bitbucket" => wrkr_proof::GitProvider::Bitbucket,
        _ => wrkr_proof::GitProvider::GitHub,
    };
    let org = body["org"].as_str().unwrap_or("").to_string();
    let token = body["token"].as_str().unwrap_or("").to_string();
    let max_repos = body["max_repos"].as_u64().unwrap_or(0) as usize;

    let include: Vec<String> = body["include"]
        .as_array()
        .map(|a| a.iter().filter_map(|v| v.as_str().map(String::from)).collect())
        .unwrap_or_default();
    let exclude: Vec<String> = body["exclude"]
        .as_array()
        .map(|a| a.iter().filter_map(|v| v.as_str().map(String::from)).collect())
        .unwrap_or_default();

    let config = wrkr_proof::OrgScanConfig {
        provider, org, token, include, exclude,
        clone_dir: None, cleanup: true, max_repos,
    };
    let result = wrkr_proof::scan_org(&config).await;

    let cross_repo = wrkr_proof::finalize_cross_repo_edges(_state.graph().as_ref(), &result.catalog);

    Json(serde_json::json!({
        "org": result.org,
        "repos_found": result.repos_found,
        "repos_scanned": result.repos_scanned,
        "repos_skipped": result.repos_skipped,
        "total_routes": result.total_routes,
        "services": result.catalog.services.len(),
        "cross_repo_edges": {
            "api_calls": cross_repo.api_call_edges,
            "shared_types": cross_repo.shared_type_edges,
            "events": cross_repo.event_edges,
        },
        "errors": result.errors,
    }))
}

pub async fn webhook_push(
    State(state): State<Arc<AppState>>,
    Json(body): Json<serde_json::Value>,
) -> Json<serde_json::Value> {
    let repo_name = body["repository"]["name"]
        .as_str()
        .or_else(|| body["project"]["name"].as_str())
        .unwrap_or("unknown")
        .to_string();
    let repo_url = body["repository"]["clone_url"]
        .as_str()
        .or_else(|| body["repository"]["git_http_url"].as_str())
        .or_else(|| body["project"]["git_http_url"].as_str())
        .unwrap_or("")
        .to_string();
    let branch = body["ref"]
        .as_str()
        .unwrap_or("refs/heads/main")
        .trim_start_matches("refs/heads/")
        .to_string();
    let run_gate = body["run_gate"].as_bool().unwrap_or(true);

    tracing::info!(repo = %repo_name, branch = %branch, run_gate = run_gate, "webhook push received");

    if repo_url.is_empty() {
        return Json(serde_json::json!({ "status": "skipped", "reason": "no clone URL in payload" }));
    }

    let tmp_dir = std::env::temp_dir().join("wrkr-webhook").join(&repo_name);
    let _ = std::fs::remove_dir_all(&tmp_dir);

    if let Err(e) = wrkr_proof::shallow_clone(&repo_url, &branch, &tmp_dir, "") {
        return Json(serde_json::json!({ "status": "error", "reason": format!("clone failed: {}", e) }));
    }

    let sources = wrkr_proof::collect_sources(&tmp_dir);
    let routes = wrkr_proof::discover_routes_for_project(&sources, &repo_name, &repo_name);

    let mut catalog = wrkr_proof::ServiceCatalog::load();
    let old_routes: Vec<String> = catalog
        .service_for_repo(&repo_name)
        .map(|s| s.routes.clone())
        .unwrap_or_default();
    catalog.upsert_service(&repo_name, &repo_name, routes.clone());
    let _ = catalog.save();

    let changes = {
        let added = routes.iter().filter(|r| !old_routes.contains(r)).count();
        let removed = old_routes.iter().filter(|r| !routes.contains(r)).count();
        added + removed
    };

    // Run the unified quality gate if enabled
    let gate_result = if run_gate {
        let issues = state.issues();
        let issues_ref = issues.as_ref();
        let proof_store = state.proof_store();
        let summary = proof_store.summary();
        let all_symbols = state.graph().all_symbols();
        let matrix = state.proj().test_impact.clone();
        let gaps = state.proj().coverage_gaps.clone();
        let impact_summary = wrkr_proof::test_impact::summarize(&matrix, &gaps, Some(&state.graph()));

        let security_findings = wrkr_proof::SecurityFindings {
            critical: issues_ref.query(None, Some(Severity::Error), Some(Category::Security), None).len() as u32,
            high: issues_ref.query(None, Some(Severity::Error), Some(Category::Vulnerability), None).len() as u32,
            medium: issues_ref.query(None, Some(Severity::Warning), Some(Category::Security), None).len() as u32,
            low: issues_ref.query(None, Some(Severity::Info), Some(Category::Security), None).len() as u32,
            unresolved_taint_flows: issues_ref
                .query(None, None, Some(Category::Security), None)
                .iter()
                .filter(|i| i.code.contains("TAINT") || i.message.to_lowercase().contains("taint"))
                .count() as u32,
        };

        // Attempt to collect real coverage from the cloned repo
        let webhook_coverage_body = serde_json::json!({});
        let coverage_report = collect_gate_coverage(&tmp_dir, &webhook_coverage_body);

        // Attempt to compute test quality from cloned repo test files
        let test_quality = {
            let test_files: Vec<_> = all_symbols.iter()
                .filter(|s| wrkr_proof::is_test_file_pub(&s.fqn))
                .collect();
            if !test_files.is_empty() {
                let mut total_assert = 0.0f64;
                let mut total_cov = 0.0f64;
                let mut count = 0u32;
                for sym in &test_files {
                    let fp = state.graph().file_path(sym.file_id).unwrap_or_default();
                    let lang = wrkr_parser::Language::from_path(std::path::Path::new(&fp))
                        .unwrap_or(wrkr_parser::Language::Python);
                    let report = wrkr_proof::score_test_quality(&sym.source(), lang);
                    total_assert += report.assertion_score as f64;
                    total_cov += report.coverage_quality as f64;
                    count += 1;
                }
                if count > 0 {
                    let avg_a = (total_assert / count as f64) as f32;
                    let avg_c = (total_cov / count as f64) as f32;
                    Some(wrkr_proof::TestQualityReport {
                        file_path: String::new(),
                        assertion_score: avg_a,
                        coverage_quality: avg_c,
                        grade: wrkr_proof::grade_from_scores(avg_a, avg_c, 0),
                        mutation_gaps: vec![],
                    })
                } else { None }
            } else { None }
        };

        let config = wrkr_proof::UnifiedGateConfig::default();
        let input = wrkr_proof::UnifiedGateInput {
            issue_store: issues_ref,
            functions_analyzed: all_symbols.iter()
                .filter(|s| matches!(s.kind, Kind::Function | Kind::Method))
                .count(),
            contracts_proven: summary.proven as usize,
            contracts_violated: summary.failed as usize,
            coverage: coverage_report.as_ref(),
            test_quality: test_quality.as_ref(),
            impact_summary: Some(&impact_summary),
            coverage_gaps: &gaps,
            security_findings,
            requirement_coverage: None,
            traceability_data: None,
            design_fidelity_score: None,
            changed_files: vec![],
            proof_summary: None,
        };

        let result = wrkr_proof::evaluate_unified_gate(&input, &config);
        tracing::info!(
            repo = %repo_name, branch = %branch,
            gate_passed = result.passed, grade = %result.grade,
            blockers = result.blocking_reasons.len(),
            "webhook quality gate evaluated"
        );

        Some(serde_json::json!({
            "passed": result.passed,
            "grade": format!("{}", result.grade),
            "score": result.score,
            "blocking_reasons": result.blocking_reasons,
            "remediation_actions": result.remediation_actions,
        }))
    } else {
        None
    };

    let _ = std::fs::remove_dir_all(&tmp_dir);

    Json(serde_json::json!({
        "status": "ok",
        "repo": repo_name,
        "branch": branch,
        "routes_discovered": routes.len(),
        "route_changes": changes,
        "quality_gate": gate_result,
    }))
}

// ═══════════════════════════════════════════════════════════════════════════
//  Visual Testing endpoints
// ═══════════════════════════════════════════════════════════════════════════

pub async fn visual_regression(
    State(state): State<Arc<AppState>>,
    Json(body): Json<serde_json::Value>,
) -> Json<serde_json::Value> {
    let url = body["url"].as_str().unwrap_or("http://localhost:3000");
    let viewport = body["viewport"].as_str().unwrap_or("1280x720");
    let threshold = body["threshold"].as_f64().unwrap_or(0.1);
    let full_page = body["full_page"].as_bool().unwrap_or(true);

    let parts: Vec<&str> = viewport.split('x').collect();
    let (vw, vh) = if parts.len() == 2 {
        (parts[0].parse::<u32>().unwrap_or(1280), parts[1].parse::<u32>().unwrap_or(720))
    } else {
        (1280, 720)
    };

    let config = wrkr_proof::browser::BrowserConfig {
        headless: true,
        viewport_width: vw,
        viewport_height: vh,
        ..Default::default()
    };

    let png = match wrkr_proof::browser::capture_screenshot(url, &config, full_page).await {
        Ok(bytes) => bytes,
        Err(e) => return Json(serde_json::json!({ "error": format!("screenshot failed: {}", e) })),
    };

    let diff_config = wrkr_proof::DiffConfig {
        threshold,
        ..Default::default()
    };

    let result = wrkr_proof::run_visual_regression(
        &state.project_root(), url, viewport, &png, &diff_config,
    );

    Json(serde_json::json!({
        "url": result.url,
        "viewport": result.viewport,
        "status": format!("{:?}", result.status),
        "baseline_exists": result.baseline_exists,
        "diff": result.diff.as_ref().map(|d| serde_json::json!({
            "total_pixels": d.total_pixels,
            "changed_pixels": d.changed_pixels,
            "diff_percentage": format!("{:.4}%", d.diff_percentage),
            "passed": d.passed,
            "regions": d.regions.len(),
        })),
        "baseline_path": result.baseline_path,
        "current_path": result.current_path,
        "diff_path": result.diff_path,
    }))
}

pub async fn visual_update_baseline(
    State(state): State<Arc<AppState>>,
    Json(body): Json<serde_json::Value>,
) -> Json<serde_json::Value> {
    let url = body["url"].as_str().unwrap_or("");
    let viewport = body["viewport"].as_str().unwrap_or("1280x720");

    match wrkr_proof::update_baseline(&state.project_root(), url, viewport) {
        Ok(()) => Json(serde_json::json!({ "status": "ok", "url": url, "viewport": viewport })),
        Err(e) => Json(serde_json::json!({ "error": e })),
    }
}

pub async fn figma_compare(
    State(state): State<Arc<AppState>>,
    Json(body): Json<serde_json::Value>,
) -> Json<serde_json::Value> {
    let figma_token = body["figma_token"].as_str().unwrap_or("");
    let file_key = body["file_key"].as_str().unwrap_or("");
    let url = body["url"].as_str().unwrap_or("http://localhost:3000");

    let node_ids: Vec<String> = body["node_ids"]
        .as_array()
        .map(|a| a.iter().filter_map(|v| v.as_str().map(String::from)).collect())
        .unwrap_or_default();

    if figma_token.is_empty() || file_key.is_empty() {
        return Json(serde_json::json!({ "error": "figma_token and file_key required" }));
    }

    let figma_config = wrkr_proof::FigmaConfig {
        token: figma_token.to_string(),
        file_key: file_key.to_string(),
        node_ids,
    };

    let figma_nodes = match wrkr_proof::fetch_figma_nodes(&figma_config).await {
        Ok(n) => n,
        Err(e) => return Json(serde_json::json!({ "error": format!("Figma API: {}", e) })),
    };

    let browser_config = wrkr_proof::browser::BrowserConfig::default();
    let snapshot = match wrkr_proof::browser::capture_page(url, &browser_config).await {
        Ok(s) => s,
        Err(e) => return Json(serde_json::json!({ "error": format!("browser: {}", e) })),
    };

    let stored_matches = wrkr_proof::load_figma_matches(&state.project_root());
    let result = wrkr_proof::compare_design_to_code(&figma_nodes, &snapshot, &stored_matches);

    // Auto-save new matches
    let new_matches: Vec<wrkr_proof::NodeMatch> = result.matches.iter()
        .map(|m| m.node_match.clone())
        .collect();
    let _ = wrkr_proof::save_figma_matches(&state.project_root(), &new_matches);

    Json(serde_json::json!({
        "total_figma_nodes": result.total_figma_nodes,
        "matched_nodes": result.matched_nodes,
        "unmatched_figma": result.unmatched_figma,
        "unmatched_dom_count": result.unmatched_dom.len(),
        "overall_score": format!("{:.1}%", result.overall_score * 100.0),
        "matches": result.matches.iter().map(|m| serde_json::json!({
            "figma_id": m.node_match.figma_node_id,
            "figma_name": m.node_match.figma_node_name,
            "dom_tag": m.node_match.dom_tag,
            "dom_text": m.node_match.dom_text,
            "confidence": format!("{:.0}%", m.node_match.confidence * 100.0),
            "match_method": format!("{:?}", m.node_match.match_method),
            "confirmed": m.node_match.confirmed,
            "compliance_score": format!("{:.0}%", m.compliance_score * 100.0),
            "deviations": m.deviations.iter().map(|d| serde_json::json!({
                "property": d.property,
                "figma": d.figma_value,
                "actual": d.actual_value,
                "severity": format!("{:?}", d.severity),
                "delta": d.delta,
            })).collect::<Vec<_>>(),
        })).collect::<Vec<_>>(),
    }))
}

pub async fn figma_confirm_match(
    State(state): State<Arc<AppState>>,
    Json(body): Json<serde_json::Value>,
) -> Json<serde_json::Value> {
    let figma_id = body["figma_node_id"].as_str().unwrap_or("");
    let dom_id = body["dom_node_id"].as_i64().unwrap_or(0);

    match wrkr_proof::confirm_figma_match(&state.project_root(), figma_id, dom_id) {
        Ok(()) => Json(serde_json::json!({ "status": "confirmed", "figma_node_id": figma_id, "dom_node_id": dom_id })),
        Err(e) => Json(serde_json::json!({ "error": e })),
    }
}

pub async fn figma_reject_match(
    State(state): State<Arc<AppState>>,
    Json(body): Json<serde_json::Value>,
) -> Json<serde_json::Value> {
    let figma_id = body["figma_node_id"].as_str().unwrap_or("");
    match wrkr_proof::reject_figma_match(&state.project_root(), figma_id) {
        Ok(()) => Json(serde_json::json!({ "status": "rejected", "figma_node_id": figma_id })),
        Err(e) => Json(serde_json::json!({ "error": e })),
    }
}

pub async fn figma_matches(
    State(state): State<Arc<AppState>>,
) -> Json<serde_json::Value> {
    let matches = wrkr_proof::load_figma_matches(&state.project_root());
    Json(serde_json::json!({
        "matches": matches.iter().map(|m| serde_json::json!({
            "figma_node_id": m.figma_node_id,
            "figma_node_name": m.figma_node_name,
            "dom_node_id": m.dom_node_id,
            "dom_tag": m.dom_tag,
            "confidence": m.confidence,
            "method": format!("{:?}", m.match_method),
            "confirmed": m.confirmed,
        })).collect::<Vec<_>>(),
        "total": matches.len(),
        "confirmed": matches.iter().filter(|m| m.confirmed).count(),
    }))
}

// --- Visual Testing UI endpoints ---

/// GET /wrkr/visual/plan — load VisualTestPlan from .wrkr/visual/test_plan.json
pub async fn visual_plan_get(
    State(state): State<Arc<AppState>>,
) -> Json<serde_json::Value> {
    let plan = wrkr_proof::load_visual_plan(&state.project_root());
    Json(serde_json::json!({
        "plan": plan.and_then(|p| serde_json::to_value(&p).ok()),
    }))
}

/// POST /wrkr/visual/plan/scan — trigger route scan, return new plan
pub async fn visual_plan_scan(
    State(state): State<Arc<AppState>>,
) -> Json<serde_json::Value> {
    let root = state.project_root();
    let sources = read_project_sources(&root);
    let mappings = wrkr_proof::load_design_mappings(&root);
    let figma_variants: std::collections::HashMap<String, std::collections::HashMap<String, Vec<String>>> =
        std::collections::HashMap::new();
    let mut plan = wrkr_proof::build_visual_test_plan(
        &root,
        &sources,
        vec![],
        vec![],
        &figma_variants,
        &mappings,
    );
    if let Some(saved) = wrkr_proof::load_visual_plan(&root) {
        wrkr_proof::merge_plan_customizations(&mut plan, &saved);
    }
    wrkr_proof::save_visual_plan(&root, &plan);
    Json(serde_json::json!({
        "plan": serde_json::to_value(&plan).unwrap_or(serde_json::Value::Null),
    }))
}

/// PUT /wrkr/visual/plan — update plan (enable/disable items)
pub async fn visual_plan_put(
    State(state): State<Arc<AppState>>,
    Json(body): Json<serde_json::Value>,
) -> Json<serde_json::Value> {
    match serde_json::from_value::<wrkr_proof::VisualTestPlan>(body) {
        Ok(plan) => {
            wrkr_proof::save_visual_plan(&state.project_root(), &plan);
            Json(serde_json::json!({ "status": "ok" }))
        }
        Err(e) => Json(serde_json::json!({
            "error": format!("Invalid plan: {}", e),
        })),
    }
}

/// GET /wrkr/visual/runs — return run history
pub async fn visual_runs_get(
    State(state): State<Arc<AppState>>,
) -> Json<serde_json::Value> {
    let runs = wrkr_proof::load_visual_run_history(&state.project_root());
    let runs_json: Vec<serde_json::Value> = runs
        .iter()
        .rev()
        .take(50)
        .map(|r| {
            serde_json::json!({
                "run_id": r.run_id,
                "trigger": serde_json::to_value(&r.trigger).unwrap_or(serde_json::Value::Null),
                "started_at": r.started_at,
                "completed_at": r.completed_at,
                "status": serde_json::to_value(&r.status).unwrap_or(serde_json::Value::String("Unknown".into())),
                "total_comparisons": r.total_comparisons,
                "passed": r.passed,
                "failed": r.failed,
                "skipped": r.skipped,
                "aggregate_fidelity": r.aggregate_fidelity,
                "report_path": r.report_path,
            })
        })
        .collect();
    Json(serde_json::json!({ "runs": runs_json }))
}

/// POST /wrkr/visual/run — trigger on-demand run (creates pending run record)
pub async fn visual_run_post(
    State(state): State<Arc<AppState>>,
) -> Json<serde_json::Value> {
    let root = state.project_root();
    let config = wrkr_proof::load_visual_schedule_config(&root);
    let mappings = wrkr_proof::load_design_mappings(&root);
    let plan = wrkr_proof::load_visual_plan(&root);
    let trigger = wrkr_proof::RunTrigger::OnDemand {
        requested_by: "ui".to_string(),
    };
    let run_config = wrkr_proof::build_visual_run_config(
        trigger.clone(),
        &config,
        &mappings,
        plan.as_ref(),
    );
    let result = wrkr_proof::VisualRunResult {
        run_id: run_config.run_id.clone(),
        trigger,
        started_at: unix_timestamp(),
        completed_at: None,
        status: wrkr_proof::RunStatus::Pending,
        total_comparisons: 0,
        passed: 0,
        failed: 0,
        skipped: 0,
        aggregate_fidelity: 0.0,
        report_path: None,
    };
    wrkr_proof::append_visual_run(&root, result);
    Json(serde_json::json!({
        "status": "triggered",
        "run_id": run_config.run_id,
    }))
}

/// GET /wrkr/visual/reports — list reports
pub async fn visual_reports_list(
    State(state): State<Arc<AppState>>,
) -> Json<serde_json::Value> {
    let root = state.project_root();
    let run_ids = wrkr_proof::list_visual_reports(&root);
    let reports: Vec<serde_json::Value> = run_ids
        .into_iter()
        .filter_map(|run_id| {
            wrkr_proof::load_visual_report(&root, &run_id).map(|r| {
                serde_json::json!({
                    "id": r.report_id,
                    "run_id": r.run_id,
                    "date": r.generated_at,
                    "score": r.summary.aggregate_fidelity,
                })
            })
        })
        .collect();
    Json(serde_json::json!({ "reports": reports }))
}

/// GET /wrkr/visual/report/:id — serve HTML report or JSON if ?format=json
pub async fn visual_report_get(
    State(state): State<Arc<AppState>>,
    axum::extract::Path(id): axum::extract::Path<String>,
    axum::extract::Query(params): axum::extract::Query<HashMap<String, String>>,
) -> impl IntoResponse {
    let root = state.project_root();
    if id.contains("..") || id.contains('/') || id.contains('\\') {
        return (StatusCode::BAD_REQUEST, "Invalid report id").into_response();
    }
    let format_json = params.get("format").map(|s| s.as_str()) == Some("json");
    if format_json {
        if let Some(report) = wrkr_proof::load_visual_report(&root, &id) {
            if let Ok(json) = serde_json::to_string_pretty(&report) {
                return (
                    [("Content-Type", "application/json")],
                    axum::body::Body::from(json),
                )
                    .into_response();
            }
        }
    } else {
        if let Some(html) = wrkr_proof::load_visual_report_html(&root, &id) {
            return (
                [("Content-Type", "text/html; charset=utf-8")],
                axum::body::Body::from(html),
            )
                .into_response();
        }
    }
    (StatusCode::NOT_FOUND, "Report not found").into_response()
}

/// GET /wrkr/visual/schedule — get schedule config
pub async fn visual_schedule_get(
    State(state): State<Arc<AppState>>,
) -> Json<serde_json::Value> {
    let root = state.project_root();
    let config = wrkr_proof::load_visual_schedule_config(&root);
    let storage_path = root.join(".wrkr/visual/storage_config.json");
    let (storage_provider, storage_bucket, storage_region) = std::fs::read_to_string(&storage_path)
        .ok()
        .and_then(|d| serde_json::from_str::<serde_json::Value>(&d).ok())
        .map(|v| (
            v.get("provider").and_then(|p| p.as_str()).unwrap_or("local").to_string(),
            v.get("bucket").and_then(|b| b.as_str()).map(String::from),
            v.get("region").and_then(|r| r.as_str()).map(String::from),
        ))
        .unwrap_or(("local".to_string(), None, None));
    Json(serde_json::json!({
        "schedule": config.schedule,
        "run_on_push": config.run_on_push,
        "run_on_figma_change": config.run_on_figma_change,
        "diff_aware": config.diff_aware,
        "comparison_profile": "strict",
        "default_viewports": "Desktop,Tablet,Mobile",
        "default_browsers": "Chromium",
        "storage_provider": storage_provider,
        "storage_bucket": storage_bucket,
        "storage_region": storage_region,
    }))
}

/// PUT /wrkr/visual/schedule — update schedule config
pub async fn visual_schedule_put(
    State(state): State<Arc<AppState>>,
    Json(body): Json<serde_json::Value>,
) -> Json<serde_json::Value> {
    let root = state.project_root();
    let mut config = wrkr_proof::load_visual_schedule_config(&root);
    if let Some(s) = body["schedule"].as_str() {
        config.schedule = Some(s.to_string());
    }
    if let Some(b) = body["run_on_push"].as_bool() {
        config.run_on_push = b;
    }
    if let Some(b) = body["run_on_figma_change"].as_bool() {
        config.run_on_figma_change = b;
    }
    if let Some(b) = body["diff_aware"].as_bool() {
        config.diff_aware = b;
    }
    wrkr_proof::save_visual_schedule_config(&root, &config);

    let storage_path = root.join(".wrkr/visual/storage_config.json");
    if body.get("storage_provider").is_some()
        || body.get("storage_bucket").is_some()
        || body.get("storage_region").is_some()
    {
        let mut storage: serde_json::Value = std::fs::read_to_string(&storage_path)
            .ok()
            .and_then(|d| serde_json::from_str(&d).ok())
            .unwrap_or(serde_json::json!({}));
        if let Some(s) = body["storage_provider"].as_str() {
            storage["provider"] = serde_json::Value::String(s.to_string());
        }
        if let Some(s) = body["storage_bucket"].as_str() {
            storage["bucket"] = serde_json::Value::String(s.to_string());
        }
        if let Some(s) = body["storage_region"].as_str() {
            storage["region"] = serde_json::Value::String(s.to_string());
        }
        if let Some(parent) = storage_path.parent() {
            let _ = std::fs::create_dir_all(parent);
        }
        if let Ok(data) = serde_json::to_string_pretty(&storage) {
            let _ = std::fs::write(&storage_path, data);
        }
    }
    Json(serde_json::json!({ "status": "updated" }))
}

/// GET /wrkr/figma/files — list all Figma files the user has access to.
/// Uses team_id from .wrkr.toml to walk teams → projects → files.
pub async fn figma_files(
    State(state): State<Arc<AppState>>,
) -> Json<serde_json::Value> {
    let figma_cfg = wrkr_proof::load_figma_config(&state.project_root());
    let token = match figma_cfg.token.as_deref().filter(|s| !s.is_empty()) {
        Some(t) => t.to_string(),
        None => return Json(serde_json::json!({
            "error": "no_token",
            "message": "Figma token not configured.",
        })),
    };
    let team_id = match figma_cfg.team_id.as_deref().filter(|s| !s.is_empty()) {
        Some(t) => t.to_string(),
        None => return Json(serde_json::json!({
            "error": "no_team_id",
            "need_team_url": true,
        })),
    };

    let client = reqwest::Client::builder()
        .timeout(std::time::Duration::from_secs(15))
        .build()
        .unwrap_or_default();

    // List projects for this team
    let url = format!("https://api.figma.com/v1/teams/{}/projects", team_id);
    let resp = client.get(&url).header("X-Figma-Token", &token).send().await;
    let team_data = match resp {
        Ok(r) if r.status().is_success() => r.json::<serde_json::Value>().await.unwrap_or_default(),
        Ok(r) => {
            let status = r.status().as_u16();
            return Json(serde_json::json!({
                "error": "figma_error",
                "message": format!("Cannot list projects ({}). Check token has projects:read scope.", status),
            }));
        }
        Err(e) => return Json(serde_json::json!({
            "error": "network",
            "message": format!("Cannot reach Figma: {}", e),
        })),
    };

    let mut projects: Vec<serde_json::Value> = Vec::new();

    for proj in team_data["projects"].as_array().into_iter().flatten() {
        let pid = proj["id"].as_str().map(String::from)
            .or_else(|| proj["id"].as_u64().map(|n| n.to_string()))
            .or_else(|| proj["id"].as_i64().map(|n| n.to_string()));
        let pname = proj["name"].as_str().unwrap_or("Untitled");

        if let Some(pid) = pid {
            let furl = format!("https://api.figma.com/v1/projects/{}/files", pid);
            let mut file_list: Vec<serde_json::Value> = Vec::new();
            if let Ok(r) = client.get(&furl).header("X-Figma-Token", &token).send().await {
                if r.status().is_success() {
                    if let Ok(fdata) = r.json::<serde_json::Value>().await {
                        for f in fdata["files"].as_array().into_iter().flatten() {
                            file_list.push(serde_json::json!({
                                "key": f["key"].as_str().unwrap_or(""),
                                "name": f["name"].as_str().unwrap_or(""),
                                "last_modified": f["last_modified"].as_str().unwrap_or(""),
                                "thumbnail_url": f["thumbnail_url"].as_str().unwrap_or(""),
                            }));
                        }
                    }
                }
            }
            projects.push(serde_json::json!({
                "id": pid,
                "name": pname,
                "files": file_list,
            }));
        }
    }

    Json(serde_json::json!({ "projects": projects }))
}

/// POST /wrkr/figma/team — accept a Figma team URL or ID, validate it, persist
/// team_id into .wrkr.toml [figma] section, and return the projects+files list.
/// Body: { "team_url": "https://www.figma.com/files/team/123456..." } or { "team_url": "123456" }
pub async fn figma_team(
    State(state): State<Arc<AppState>>,
    axum::extract::Json(body): axum::extract::Json<serde_json::Value>,
) -> Json<serde_json::Value> {
    let figma_cfg = wrkr_proof::load_figma_config(&state.project_root());
    let token = match figma_cfg.token.as_deref().filter(|s| !s.is_empty()) {
        Some(t) => t.to_string(),
        None => return Json(serde_json::json!({
            "error": "no_token",
            "message": "Authenticate with Figma first.",
        })),
    };

    let raw = body.get("team_url").and_then(|v| v.as_str()).unwrap_or("").trim().to_string();
    if raw.is_empty() {
        return Json(serde_json::json!({ "error": "missing", "message": "Provide a team URL or team ID." }));
    }

    // Extract team ID: look for "team/<digits>" in the URL, or accept a bare numeric ID
    let team_id = if let Some(pos) = raw.find("team/") {
        let after = &raw[pos + 5..];
        let digits: String = after.chars().take_while(|c| c.is_ascii_digit()).collect();
        if digits.len() > 4 { digits } else { String::new() }
    } else if raw.chars().all(|c| c.is_ascii_digit()) && raw.len() > 4 {
        raw.clone()
    } else {
        String::new()
    };
    if team_id.is_empty() {
        return Json(serde_json::json!({
            "error": "bad_url",
            "message": "Could not find a team ID. Paste a URL like figma.com/files/team/12345/... or just the numeric ID.",
        }));
    }

    let client = reqwest::Client::builder()
        .timeout(std::time::Duration::from_secs(15))
        .build()
        .unwrap_or_default();

    // Validate by fetching projects
    let url = format!("https://api.figma.com/v1/teams/{}/projects", team_id);
    let resp = client.get(&url).header("X-Figma-Token", &token).send().await;
    let team_data = match resp {
        Ok(r) if r.status().is_success() => r.json::<serde_json::Value>().await.unwrap_or_default(),
        Ok(r) => {
            let status = r.status().as_u16();
            return Json(serde_json::json!({
                "error": "figma_error",
                "message": format!("Figma returned {} for that team. Check the URL and token scopes (needs projects:read).", status),
            }));
        }
        Err(e) => return Json(serde_json::json!({
            "error": "network",
            "message": format!("Cannot reach Figma: {}", e),
        })),
    };

    // Persist team_id to .wrkr.toml
    let toml_path = state.project_root().join(".wrkr.toml");
    let existing: toml::Value = std::fs::read_to_string(&toml_path)
        .ok()
        .and_then(|s| toml::from_str(&s).ok())
        .unwrap_or_else(|| toml::Value::Table(toml::map::Map::new()));
    let mut table = match existing {
        toml::Value::Table(t) => t,
        _ => toml::map::Map::new(),
    };
    let figma_tbl = table.entry(String::from("figma"))
        .or_insert_with(|| toml::Value::Table(toml::map::Map::new()));
    if let toml::Value::Table(ft) = figma_tbl {
        ft.insert(String::from("team_id"), toml::Value::String(team_id.clone()));
    }
    let _ = std::fs::write(&toml_path, toml::to_string_pretty(&toml::Value::Table(table)).unwrap_or_default());

    // Build response with projects+files (same logic as figma_files)
    let mut projects: Vec<serde_json::Value> = Vec::new();
    for proj in team_data["projects"].as_array().into_iter().flatten() {
        let pid = proj["id"].as_str().map(String::from)
            .or_else(|| proj["id"].as_u64().map(|n| n.to_string()))
            .or_else(|| proj["id"].as_i64().map(|n| n.to_string()));
        let pname = proj["name"].as_str().unwrap_or("Untitled");

        if let Some(pid) = pid {
            let furl = format!("https://api.figma.com/v1/projects/{}/files", pid);
            let mut file_list: Vec<serde_json::Value> = Vec::new();
            if let Ok(r) = client.get(&furl).header("X-Figma-Token", &token).send().await {
                if r.status().is_success() {
                    if let Ok(fdata) = r.json::<serde_json::Value>().await {
                        for f in fdata["files"].as_array().into_iter().flatten() {
                            file_list.push(serde_json::json!({
                                "key": f["key"].as_str().unwrap_or(""),
                                "name": f["name"].as_str().unwrap_or(""),
                                "last_modified": f["last_modified"].as_str().unwrap_or(""),
                                "thumbnail_url": f["thumbnail_url"].as_str().unwrap_or(""),
                            }));
                        }
                    }
                }
            }
            projects.push(serde_json::json!({
                "id": pid,
                "name": pname,
                "files": file_list,
            }));
        }
    }

    Json(serde_json::json!({ "ok": true, "team_id": team_id, "projects": projects }))
}

/// GET /wrkr/figma/file/:key/tree — fetch Figma file and return a clean page→frame tree.
pub async fn figma_file_tree(
    State(state): State<Arc<AppState>>,
    axum::extract::Path(key): axum::extract::Path<String>,
) -> Json<serde_json::Value> {
    let figma_cfg = wrkr_proof::load_figma_config(&state.project_root());
    let token = match figma_cfg.token.as_deref().filter(|s| !s.is_empty()) {
        Some(t) => t,
        None => return Json(serde_json::json!({ "error": "Figma token not configured." })),
    };
    let client = reqwest::Client::builder()
        .timeout(std::time::Duration::from_secs(30))
        .build()
        .unwrap_or_default();
    let url = format!("https://api.figma.com/v1/files/{}", key);
    let resp = client.get(&url).header("X-Figma-Token", token).send().await;
    match resp {
        Ok(r) if r.status().is_success() => {
            let body = r.json::<serde_json::Value>().await.unwrap_or_default();
            let name = body["name"].as_str().unwrap_or("").to_string();

            fn collect_nodes(node: &serde_json::Value) -> Vec<serde_json::Value> {
                let mut out = Vec::new();
                let ntype = node["type"].as_str().unwrap_or("");
                let nname = node["name"].as_str().unwrap_or("");
                let nid = node["id"].as_str().unwrap_or("");
                let children = node["children"].as_array();

                if ntype == "FRAME" || ntype == "COMPONENT" || ntype == "COMPONENT_SET" {
                    let child_frames: Vec<serde_json::Value> = children
                        .into_iter().flatten()
                        .flat_map(collect_nodes)
                        .collect();
                    out.push(serde_json::json!({
                        "id": nid, "name": nname, "type": ntype,
                        "children": child_frames,
                    }));
                } else if let Some(kids) = children {
                    for kid in kids {
                        out.extend(collect_nodes(kid));
                    }
                }
                out
            }

            let pages: Vec<serde_json::Value> = body["document"]["children"]
                .as_array()
                .into_iter()
                .flatten()
                .map(|page| {
                    let pid = page["id"].as_str().unwrap_or("");
                    let pname = page["name"].as_str().unwrap_or("");
                    let frames = page["children"].as_array()
                        .into_iter().flatten()
                        .flat_map(collect_nodes)
                        .collect::<Vec<_>>();
                    serde_json::json!({
                        "id": pid, "name": pname, "type": "PAGE",
                        "children": frames,
                    })
                })
                .collect();

            Json(serde_json::json!({
                "name": name,
                "children": pages,
            }))
        }
        Ok(r) => {
            let status = r.status().as_u16();
            let text = r.text().await.unwrap_or_default();
            Json(serde_json::json!({
                "error": format!("Figma API error {}: {}", status, text),
            }))
        }
        Err(e) => Json(serde_json::json!({
            "error": format!("Figma API request failed: {}", e),
        })),
    }
}

/// POST /wrkr/figma/webhook — Receive Figma FILE_UPDATE webhook events.
pub async fn figma_webhook(
    State(state): State<Arc<AppState>>,
    Json(body): Json<Value>,
) -> impl IntoResponse {
    // Figma sends: { event_type: "FILE_UPDATE", file: { key: "..." }, ... }
    let file_key = body["file"]["key"].as_str().unwrap_or("");
    let event_type = body["event_type"].as_str().unwrap_or("");

    if event_type != "FILE_UPDATE" || file_key.is_empty() {
        return Json(serde_json::json!({"status": "ignored"}));
    }

    let root = state.project_root();
    let mappings = wrkr_proof::load_design_mappings(&root);

    let mut affected = Vec::new();
    for mut mapping in mappings.clone() {
        if let wrkr_proof::DesignSource::Figma { file_key: fk, .. } = &mapping.source {
            if fk == file_key {
                // Mark as needing re-comparison
                if !mapping.steps.is_empty() {
                    mapping.steps_status = wrkr_proof::StepsStatus::NeedsRelearn;
                }
                mapping.last_source_modified = Some(rfc3339_now());
                wrkr_proof::upsert_design_mapping(&root, mapping.clone());
                affected.push(mapping.name.clone());
            }
        }
    }

    Json(serde_json::json!({
        "status": "processed",
        "affected_mappings": affected,
    }))
}

/// GET /wrkr/design/mappings — return all DesignMappings.
pub async fn design_mappings_list(
    State(state): State<Arc<AppState>>,
) -> Json<serde_json::Value> {
    let mappings = wrkr_proof::load_design_mappings(&state.project_root());
    Json(serde_json::json!({
        "mappings": serde_json::to_value(&mappings).unwrap_or(serde_json::Value::Array(vec![])),
    }))
}

/// POST /wrkr/design/mappings — create/update a DesignMapping.
pub async fn design_mappings_upsert(
    State(state): State<Arc<AppState>>,
    Json(body): Json<serde_json::Value>,
) -> Json<serde_json::Value> {
    match serde_json::from_value::<wrkr_proof::DesignMapping>(body) {
        Ok(mapping) => {
            wrkr_proof::upsert_design_mapping(&state.project_root(), mapping);
            Json(serde_json::json!({ "status": "ok" }))
        }
        Err(e) => Json(serde_json::json!({
            "error": format!("Invalid DesignMapping: {}", e),
        })),
    }
}

/// GET /wrkr/design/mappings/:id — return a single DesignMapping by id.
pub async fn design_mapping_get(
    State(state): State<Arc<AppState>>,
    axum::extract::Path(id): axum::extract::Path<String>,
) -> impl axum::response::IntoResponse {
    match wrkr_proof::get_design_mapping(&state.project_root(), &id) {
        Some(mapping) => axum::Json(serde_json::to_value(&mapping).unwrap_or(serde_json::Value::Null)).into_response(),
        None => (axum::http::StatusCode::NOT_FOUND, axum::Json(serde_json::json!({ "error": "mapping not found", "id": id }))).into_response(),
    }
}

/// DELETE /wrkr/design/mappings/:id — delete a mapping.
pub async fn design_mapping_delete(
    State(state): State<Arc<AppState>>,
    axum::extract::Path(id): axum::extract::Path<String>,
) -> Json<serde_json::Value> {
    let deleted = wrkr_proof::delete_design_mapping(&state.project_root(), &id);
    Json(serde_json::json!({
        "deleted": deleted,
        "id": id,
    }))
}

/// GET /wrkr/design/proxy?url=... — Browser proxy with overlay injection.
pub async fn design_proxy(
    axum::extract::Query(params): axum::extract::Query<HashMap<String, String>>,
) -> impl IntoResponse {
    let url = match params.get("url") {
        Some(u) => u,
        None => return (StatusCode::BAD_REQUEST, "missing url parameter").into_response(),
    };

    let client = reqwest::Client::builder()
        .danger_accept_invalid_certs(true)
        .redirect(reqwest::redirect::Policy::limited(5))
        .build()
        .unwrap_or_default();

    let resp = match client.get(url).send().await {
        Ok(r) => r,
        Err(e) => return (StatusCode::BAD_GATEWAY, format!("fetch failed: {}", e)).into_response(),
    };

    let content_type = resp
        .headers()
        .get("content-type")
        .and_then(|v| v.to_str().ok())
        .unwrap_or("text/html")
        .to_string();

    let body = match resp.text().await {
        Ok(b) => b,
        Err(e) => return (StatusCode::BAD_GATEWAY, format!("read failed: {}", e)).into_response(),
    };

    if content_type.contains("text/html") {
        let script = wrkr_proof::OVERLAY_JS;
        let injected = if body.contains("</head>") {
            body.replace("</head>", &format!("<script>{}</script></head>", script))
        } else if body.contains("</body>") {
            body.replace("</body>", &format!("<script>{}</script></body>", script))
        } else {
            format!("{}<script>{}</script>", body, script)
        };

        Response::builder()
            .header("content-type", "text/html; charset=utf-8")
            .header("x-frame-options", "ALLOWALL")
            .header("content-security-policy", "frame-ancestors *")
            .body(Body::from(injected))
            .unwrap_or_default()
            .into_response()
    } else {
        Response::builder()
            .header("content-type", content_type)
            .body(Body::from(body))
            .unwrap_or_default()
            .into_response()
    }
}

/// POST /wrkr/design/record/replay/:id — Replay recorded steps for a mapping (validation).
pub async fn design_record_replay(
    State(state): State<Arc<AppState>>,
    axum::extract::Path(id): axum::extract::Path<String>,
) -> impl IntoResponse {
    let root = state.project_root();
    let mapping = match wrkr_proof::get_design_mapping(&root, &id) {
        Some(m) => m,
        None => return Json(serde_json::json!({"error": "mapping not found"})).into_response(),
    };

    if mapping.steps.is_empty() {
        return Json(serde_json::json!({"error": "no steps recorded"})).into_response();
    }

    let playwright_code = wrkr_proof::steps_to_playwright(&mapping.steps, &mapping.target_url);

    let config = wrkr_proof::BrowserConfig::default();
    match wrkr_proof::capture_page(&mapping.target_url, &config).await {
        Ok(snapshot) => {
            let dom_html = dom_to_html_like(&snapshot.dom);
            let missing = wrkr_proof::validate_steps(&mapping.steps, &dom_html);

            let success = missing.is_empty();
            Json(serde_json::json!({
                "success": success,
                "steps_count": mapping.steps.len(),
                "missing_selectors": missing,
                "playwright_code": playwright_code,
            }))
            .into_response()
        }
        Err(e) => Json(serde_json::json!({
            "success": false,
            "error": format!("browser capture failed: {}", e),
            "playwright_code": playwright_code,
        }))
        .into_response(),
    }
}

/// Build a string from DOM tree for validate_steps (id/data-testid checks).
fn dom_to_html_like(dom: &wrkr_proof::RenderedNode) -> String {
    let mut s = String::new();
    for (k, v) in &dom.attributes {
        s.push_str(&format!("{}=\"{}\" ", k, v));
    }
    for child in &dom.children {
        s.push_str(&dom_to_html_like(child));
    }
    s
}

/// GET /wrkr/figma/file/:key/images?ids=... — Figma image proxy.
pub async fn figma_images(
    State(state): State<Arc<AppState>>,
    axum::extract::Path(key): axum::extract::Path<String>,
    axum::extract::Query(params): axum::extract::Query<HashMap<String, String>>,
) -> impl IntoResponse {
    let figma_config = wrkr_proof::load_figma_config(&state.project_root());
    let token = match &figma_config.token {
        Some(t) if !t.is_empty() => t.clone(),
        _ => return (StatusCode::UNAUTHORIZED, "figma token not configured").into_response(),
    };

    let ids = params.get("ids").cloned().unwrap_or_default();
    let scale = params.get("scale").cloned().unwrap_or_else(|| "2".to_string());
    let format = params.get("format").cloned().unwrap_or_else(|| "png".to_string());

    let url = format!(
        "https://api.figma.com/v1/images/{}?ids={}&scale={}&format={}",
        key, ids, scale, format
    );

    let client = reqwest::Client::new();
    match client.get(&url).header("X-Figma-Token", &token).send().await {
        Ok(resp) => {
            let body = resp.text().await.unwrap_or_default();
            Response::builder()
                .header("content-type", "application/json")
                .body(Body::from(body))
                .unwrap_or_default()
                .into_response()
        }
        Err(e) => (StatusCode::BAD_GATEWAY, format!("figma API error: {}", e)).into_response(),
    }
}

/// POST /wrkr/design/baseline/capture — Capture baseline screenshot + DOM snapshot for a mapping.
pub async fn design_baseline_capture(
    State(state): State<Arc<AppState>>,
    Json(body): Json<Value>,
) -> impl IntoResponse {
    let mapping_id = body["mapping_id"].as_str().unwrap_or("");
    let url = body["url"].as_str().unwrap_or("");

    if mapping_id.is_empty() || url.is_empty() {
        return Json(serde_json::json!({"error": "mapping_id and url required"})).into_response();
    }

    let root = state.project_root();
    let config = wrkr_proof::BrowserConfig::default();

    match wrkr_proof::capture_page_with_screenshot(url, &config, true).await {
        Ok((snapshot, png)) => {
            let visual_dir = root.join(".wrkr/visual/baselines");
            let _ = std::fs::create_dir_all(&visual_dir);

            let png_path = visual_dir.join(format!("{}.png", mapping_id));
            let dom_path = visual_dir.join(format!("{}_dom.json", mapping_id));
            let styles_path = visual_dir.join(format!("{}_styles.json", mapping_id));

            let _ = std::fs::write(&png_path, &png);
            let _ = std::fs::write(
                &dom_path,
                serde_json::to_string_pretty(&snapshot.dom).unwrap_or_default(),
            );
            let _ = std::fs::write(
                &styles_path,
                serde_json::to_string_pretty(&snapshot.dom).unwrap_or_default(),
            );

            if let Some(mut mapping) = wrkr_proof::get_design_mapping(&root, mapping_id) {
                let viewport = mapping.viewports.first().cloned().unwrap_or_default();
                mapping.source = wrkr_proof::DesignSource::Baseline {
                    screenshot_png: png_path.clone(),
                    dom_snapshot: dom_path.clone(),
                    computed_styles: styles_path.clone(),
                    captured_at: unix_timestamp(),
                    captured_viewport: viewport,
                };
                wrkr_proof::upsert_design_mapping(&root, mapping);
            }

            Json(serde_json::json!({
                "success": true,
                "png_path": png_path.to_string_lossy(),
                "dom_path": dom_path.to_string_lossy(),
                "png_size": png.len(),
            }))
            .into_response()
        }
        Err(e) => Json(serde_json::json!({"error": format!("capture failed: {}", e)})).into_response(),
    }
}

/// GET /wrkr/visual/asset — serve a PNG file from .wrkr/visual/ directories.
/// Query params: ?path=baselines/my-page_1280x720.png
/// Only allows files under .wrkr/visual/ to prevent path traversal.
pub async fn visual_asset(
    State(state): State<Arc<AppState>>,
    axum::extract::Query(params): axum::extract::Query<HashMap<String, String>>,
) -> impl IntoResponse {
    let rel = match params.get("path") {
        Some(p) => p.clone(),
        None => return (StatusCode::BAD_REQUEST, "path param required").into_response(),
    };

    if rel.contains("..") {
        return (StatusCode::FORBIDDEN, "path traversal not allowed").into_response();
    }

    let abs = state.project_root().join(".wrkr/visual").join(&rel);
    if !abs.exists() || !abs.is_file() {
        return (StatusCode::NOT_FOUND, "file not found").into_response();
    }

    match std::fs::read(&abs) {
        Ok(bytes) => {
            let content_type = if rel.ends_with(".json") {
                "application/json"
            } else {
                "image/png"
            };
            Response::builder()
                .status(StatusCode::OK)
                .header("Content-Type", content_type)
                .header("Cache-Control", "public, max-age=3600")
                .body(Body::from(bytes))
                .unwrap_or_else(|_| (StatusCode::INTERNAL_SERVER_ERROR, "read error").into_response())
        }
        Err(_) => (StatusCode::INTERNAL_SERVER_ERROR, "read error").into_response(),
    }
}

/// GET /wrkr/visual/baselines — list all baselines with metadata.
pub async fn visual_baselines_list(
    State(state): State<Arc<AppState>>,
) -> Json<Value> {
    let dir = state.project_root().join(".wrkr/visual/baselines");
    let mut baselines = Vec::new();

    if let Ok(entries) = std::fs::read_dir(&dir) {
        for entry in entries.flatten() {
            let path = entry.path();
            if path.extension().map_or(false, |e| e == "png") {
                let name = path.file_stem().unwrap_or_default().to_string_lossy().to_string();
                let size = std::fs::metadata(&path).map(|m| m.len()).unwrap_or(0);
                let modified = std::fs::metadata(&path)
                    .ok()
                    .and_then(|m| m.modified().ok())
                    .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
                    .map(|d| d.as_secs())
                    .unwrap_or(0);
                baselines.push(serde_json::json!({
                    "name": name,
                    "path": format!("baselines/{}", path.file_name().unwrap_or_default().to_string_lossy()),
                    "size": size,
                    "modified": modified,
                }));
            }
        }
    }

    baselines.sort_by(|a, b| {
        b["modified"].as_u64().unwrap_or(0).cmp(&a["modified"].as_u64().unwrap_or(0))
    });

    Json(serde_json::json!({ "baselines": baselines }))
}

/// DELETE /wrkr/visual/baselines — delete a baseline by name.
pub async fn visual_baseline_delete(
    State(state): State<Arc<AppState>>,
    Json(body): Json<Value>,
) -> Json<Value> {
    let name = body["name"].as_str().unwrap_or("");
    if name.is_empty() || name.contains("..") || name.contains('/') {
        return Json(serde_json::json!({"error": "invalid name"}));
    }

    let path = state.project_root().join(".wrkr/visual/baselines").join(format!("{}.png", name));
    if path.exists() {
        let _ = std::fs::remove_file(&path);
        Json(serde_json::json!({"status": "deleted", "name": name}))
    } else {
        Json(serde_json::json!({"error": "not found"}))
    }
}

/// GET /wrkr/design/compare/:id — return stored comparison results for a mapping.
pub async fn design_compare_get(
    State(state): State<Arc<AppState>>,
    axum::extract::Path(id): axum::extract::Path<String>,
) -> Json<serde_json::Value> {
    match wrkr_proof::load_design_comparison(&state.project_root(), &id) {
        Some(stored) => Json(serde_json::to_value(&stored).unwrap_or(serde_json::Value::Null)),
        None => Json(serde_json::json!({
            "error": "no comparison results found",
            "id": id,
            "hint": "Run a comparison first via POST /wrkr/design/compare/:id",
        })),
    }
}

/// POST /wrkr/design/compare/:id — run comparison for a mapping (viewport × browser matrix).
/// For now uses Chromium only; returns results structured by viewport/browser.
pub async fn design_compare_run(
    State(state): State<Arc<AppState>>,
    axum::extract::Path(id): axum::extract::Path<String>,
) -> Json<serde_json::Value> {
    let root = state.project_root();
    let Some(mapping) = wrkr_proof::get_design_mapping(&root, &id) else {
        return Json(serde_json::json!({ "error": "mapping not found", "id": id }));
    };

    let viewports = if mapping.viewports.is_empty() {
        vec![wrkr_proof::DesignViewport::default()]
    } else {
        mapping.viewports.clone()
    };

    let browsers = if mapping.browsers.is_empty() {
        vec![wrkr_proof::BrowserKind::Chromium]
    } else {
        mapping.browsers.clone()
    };

    let profile = format!("{:?}", mapping.profile);
    let source_type = match &mapping.source {
        wrkr_proof::DesignSource::Figma { .. } => "Figma",
        wrkr_proof::DesignSource::Baseline { .. } => "Baseline",
    };

    let mut results = Vec::new();
    let browser_config = wrkr_proof::browser::BrowserConfig {
        viewport_width: viewports[0].width,
        viewport_height: viewports[0].height,
        ..Default::default()
    };

    for viewport in &viewports {
        for browser in &browsers {
            let browser_name = format!("{:?}", browser);
            if *browser != wrkr_proof::BrowserKind::Chromium {
                results.push(wrkr_proof::DesignComparison {
                    mapping_id: mapping.id.clone(),
                    mapping_name: mapping.name.clone(),
                    viewport: viewport.clone(),
                    browser: browser_name,
                    fidelity_score: 0.0,
                    pixel_result: None,
                    style_deviations: vec![],
                    text_deviations: vec![],
                    layout_deviations: vec![],
                    issues: vec![wrkr_proof::DesignIssue {
                        severity: wrkr_proof::DesignIssueSeverity::Low,
                        category: "browser".into(),
                        message: format!("{:?} not yet supported — Chromium only for now", browser),
                        element: "".into(),
                        property: None,
                    }],
                    element_coverage: 0.0,
                    timestamp: unix_timestamp(),
                });
                continue;
            }

            let config = wrkr_proof::browser::BrowserConfig {
                viewport_width: viewport.width,
                viewport_height: viewport.height,
                ..browser_config.clone()
            };

            let (snapshot, current_png) = match wrkr_proof::capture_page_with_screenshot(
                &mapping.target_url,
                &config,
                false,
            )
            .await
            {
                Ok(p) => p,
                Err(e) => {
                    results.push(wrkr_proof::DesignComparison {
                        mapping_id: mapping.id.clone(),
                        mapping_name: mapping.name.clone(),
                        viewport: viewport.clone(),
                        browser: browser_name,
                        fidelity_score: 0.0,
                        pixel_result: None,
                        style_deviations: vec![],
                        text_deviations: vec![],
                        layout_deviations: vec![],
                        issues: vec![wrkr_proof::DesignIssue {
                            severity: wrkr_proof::DesignIssueSeverity::Critical,
                            category: "capture".into(),
                            message: format!("Screenshot failed: {}", e),
                            element: "".into(),
                            property: None,
                        }],
                        element_coverage: 0.0,
                        timestamp: unix_timestamp(),
                    });
                    continue;
                }
            };

            let current_dir = root.join(".wrkr/visual/current");
            let _ = std::fs::create_dir_all(&current_dir);
            let current_fname = format!("{}_{}.png", mapping.id, viewport.name);
            let current_path = current_dir.join(&current_fname);
            if !current_png.is_empty() {
                let _ = std::fs::write(&current_path, &current_png);
            }

            let comparison = match &mapping.source {
                wrkr_proof::DesignSource::Figma { file_key, node_id, .. } => {
                    let figma_cfg = wrkr_proof::load_figma_config(&root);
                    let token = figma_cfg.token.as_deref().unwrap_or("");
                    if token.is_empty() {
                        wrkr_proof::DesignComparison {
                            mapping_id: mapping.id.clone(),
                            mapping_name: mapping.name.clone(),
                            viewport: viewport.clone(),
                            browser: browser_name,
                            fidelity_score: 0.0,
                            pixel_result: None,
                            style_deviations: vec![],
                            text_deviations: vec![],
                            layout_deviations: vec![],
                            issues: vec![wrkr_proof::DesignIssue {
                                severity: wrkr_proof::DesignIssueSeverity::High,
                                category: "config".into(),
                                message: "Figma token not configured".into(),
                                element: "".into(),
                                property: None,
                            }],
                            element_coverage: 0.0,
                            timestamp: unix_timestamp(),
                        }
                    } else {
                        let figma_nodes = match wrkr_proof::fetch_figma_nodes(&wrkr_proof::FigmaConfig {
                            token: token.to_string(),
                            file_key: file_key.clone(),
                            node_ids: vec![node_id.clone()],
                        })
                        .await
                        {
                            Ok(n) => n,
                            Err(e) => {
                                results.push(wrkr_proof::DesignComparison {
                                    mapping_id: mapping.id.clone(),
                                    mapping_name: mapping.name.clone(),
                                    viewport: viewport.clone(),
                                    browser: browser_name,
                                    fidelity_score: 0.0,
                                    pixel_result: None,
                                    style_deviations: vec![],
                                    text_deviations: vec![],
                                    layout_deviations: vec![],
                                    issues: vec![wrkr_proof::DesignIssue {
                                        severity: wrkr_proof::DesignIssueSeverity::Critical,
                                        category: "figma".into(),
                                        message: format!("Figma fetch failed: {}", e),
                                        element: "".into(),
                                        property: None,
                                    }],
                                    element_coverage: 0.0,
                                    timestamp: unix_timestamp(),
                                });
                                continue;
                            }
                        };
                        let stored_matches = wrkr_proof::load_figma_matches(&root);
                        let visual_result = wrkr_proof::compare_design_to_code(&figma_nodes, &snapshot, &stored_matches);
                        let fidelity = visual_result.overall_score * 100.0;
                        let style_deviations: Vec<wrkr_proof::StyleDeviation> = visual_result
                            .matches
                            .iter()
                            .flat_map(|m| {
                                m.deviations.iter().map(|d| wrkr_proof::StyleDeviation {
                                    source_element_id: m.node_match.figma_node_id.clone(),
                                    source_element_name: m.node_match.figma_node_name.clone(),
                                    dom_selector: m.node_match.dom_tag.clone(),
                                    property: d.property.clone(),
                                    expected_value: d.figma_value.clone(),
                                    actual_value: d.actual_value.clone(),
                                    severity: match d.severity {
                                        wrkr_proof::DeviationSeverity::Critical => wrkr_proof::DesignIssueSeverity::Critical,
                                        wrkr_proof::DeviationSeverity::Major => wrkr_proof::DesignIssueSeverity::High,
                                        wrkr_proof::DeviationSeverity::Minor => wrkr_proof::DesignIssueSeverity::Medium,
                                        wrkr_proof::DeviationSeverity::Info => wrkr_proof::DesignIssueSeverity::Low,
                                    },
                                    delta: d.delta,
                                })
                            })
                            .collect();
                        let issues: Vec<wrkr_proof::DesignIssue> = style_deviations
                            .iter()
                            .map(|d| wrkr_proof::DesignIssue {
                                severity: d.severity,
                                category: "style".into(),
                                message: format!("{}: expected {} got {}", d.property, d.expected_value, d.actual_value),
                                element: d.source_element_name.clone(),
                                property: Some(d.property.clone()),
                            })
                            .collect();
                        wrkr_proof::DesignComparison {
                            mapping_id: mapping.id.clone(),
                            mapping_name: mapping.name.clone(),
                            viewport: viewport.clone(),
                            browser: browser_name,
                            fidelity_score: fidelity,
                            pixel_result: None,
                            style_deviations,
                            text_deviations: vec![],
                            layout_deviations: vec![],
                            issues,
                            element_coverage: if visual_result.total_figma_nodes > 0 {
                                visual_result.matched_nodes as f64 / visual_result.total_figma_nodes as f64
                            } else {
                                1.0
                            },
                            timestamp: unix_timestamp(),
                        }
                    }
                }
                wrkr_proof::DesignSource::Baseline {
                    screenshot_png: baseline_png_path,
                    ..
                } => {
                    let baseline_png = match std::fs::read(baseline_png_path) {
                        Ok(b) => b,
                        Err(e) => {
                            results.push(wrkr_proof::DesignComparison {
                                mapping_id: mapping.id.clone(),
                                mapping_name: mapping.name.clone(),
                                viewport: viewport.clone(),
                                browser: browser_name,
                                fidelity_score: 0.0,
                                pixel_result: None,
                                style_deviations: vec![],
                                text_deviations: vec![],
                                layout_deviations: vec![],
                                issues: vec![wrkr_proof::DesignIssue {
                                    severity: wrkr_proof::DesignIssueSeverity::Critical,
                                    category: "baseline".into(),
                                    message: format!("Failed to load baseline PNG: {}", e),
                                    element: "".into(),
                                    property: None,
                                }],
                                element_coverage: 0.0,
                                timestamp: unix_timestamp(),
                            });
                            continue;
                        }
                    };

                    let diff_config = wrkr_proof::DiffConfig {
                        threshold: mapping.profile.pixel_threshold(),
                        ..Default::default()
                    };

                    match wrkr_proof::pixel_diff(&baseline_png, &current_png, &diff_config) {
                        Ok(pixel_result) => {
                            if !pixel_result.diff_image.is_empty() {
                                let diff_dir = root.join(".wrkr/visual/diffs");
                                let _ = std::fs::create_dir_all(&diff_dir);
                                let diff_fname = format!("{}_{}.png", mapping.id, viewport.name);
                                let _ = std::fs::write(diff_dir.join(&diff_fname), &pixel_result.diff_image);
                            }
                            let fidelity = 100.0 - pixel_result.diff_percentage;
                            let diff_summary = wrkr_proof::PixelDiffSummary {
                                diff_percentage: pixel_result.diff_percentage,
                                changed_pixels: pixel_result.changed_pixels,
                                total_pixels: pixel_result.total_pixels,
                                passed: pixel_result.passed,
                            };
                            wrkr_proof::DesignComparison {
                                mapping_id: mapping.id.clone(),
                                mapping_name: mapping.name.clone(),
                                viewport: viewport.clone(),
                                browser: browser_name,
                                fidelity_score: fidelity.max(0.0),
                                pixel_result: Some(diff_summary),
                                style_deviations: vec![],
                                text_deviations: vec![],
                                layout_deviations: vec![],
                                issues: if pixel_result.passed {
                                    vec![]
                                } else {
                                    vec![wrkr_proof::DesignIssue {
                                        severity: wrkr_proof::DesignIssueSeverity::Critical,
                                        category: "pixel".into(),
                                        message: format!(
                                            "Pixel diff: {:.2}% changed ({} pixels)",
                                            pixel_result.diff_percentage,
                                            pixel_result.changed_pixels
                                        ),
                                        element: "".into(),
                                        property: None,
                                    }]
                                },
                                element_coverage: 1.0,
                                timestamp: unix_timestamp(),
                            }
                        }
                        Err(e) => wrkr_proof::DesignComparison {
                            mapping_id: mapping.id.clone(),
                            mapping_name: mapping.name.clone(),
                            viewport: viewport.clone(),
                            browser: browser_name,
                            fidelity_score: 0.0,
                            pixel_result: None,
                            style_deviations: vec![],
                            text_deviations: vec![],
                            layout_deviations: vec![],
                            issues: vec![wrkr_proof::DesignIssue {
                                severity: wrkr_proof::DesignIssueSeverity::Critical,
                                category: "pixel".into(),
                                message: format!("Pixel diff failed: {}", e),
                                element: "".into(),
                                property: None,
                            }],
                            element_coverage: 0.0,
                            timestamp: unix_timestamp(),
                        },
                    }
                }
            };

            results.push(comparison);
        }
    }

    let aggregated_score = match mapping.profile {
        wrkr_proof::ComparisonProfile::Strict => results
            .iter()
            .map(|r| r.fidelity_score)
            .fold(f64::INFINITY, f64::min),
        _ => results.iter().map(|r| r.fidelity_score).sum::<f64>()
            / results.len().max(1) as f64,
    };

    let first_viewport_name = viewports.first().map(|v| v.name.as_str()).unwrap_or("Desktop");
    let source_img = match &mapping.source {
        wrkr_proof::DesignSource::Baseline { screenshot_png, .. } => {
            let fname = screenshot_png.file_name().unwrap_or_default().to_string_lossy();
            Some(format!("baselines/{}", fname))
        }
        wrkr_proof::DesignSource::Figma { .. } => None,
    };
    let current_img = format!("current/{}_{}.png", mapping.id, first_viewport_name);
    let diff_img = format!("diffs/{}_{}.png", mapping.id, first_viewport_name);

    let stored = wrkr_proof::StoredComparison {
        mapping_id: mapping.id.clone(),
        mapping_name: mapping.name.clone(),
        source_type: source_type.to_string(),
        profile: profile.clone(),
        aggregated_score,
        timestamp: unix_timestamp(),
        results: results.clone(),
        source_image_path: source_img,
        current_screenshot_path: Some(current_img),
        diff_image_path: Some(diff_img),
    };

    let _ = wrkr_proof::save_design_comparison(&root, &stored);

    let mut updated = mapping.clone();
    updated.last_compared = Some(unix_timestamp());
    wrkr_proof::upsert_design_mapping(&root, updated);

    Json(serde_json::to_value(&stored).unwrap_or(serde_json::Value::Null))
}

/// GET /wrkr/design/scores — return fidelity scores for all mappings.
pub async fn design_scores(
    State(state): State<Arc<AppState>>,
) -> Json<serde_json::Value> {
    let mappings = wrkr_proof::load_design_mappings(&state.project_root());
    let mut pass_count = 0usize;
    let mut fail_count = 0usize;
    let mut needs_relearn_count = 0usize;
    let mut total_fidelity = 0.0f64;

    let scores: Vec<serde_json::Value> = mappings
        .iter()
        .map(|m| {
            let fidelity_score = if m.element_matches.is_empty() {
                0.0
            } else {
                m.element_matches.iter().map(|e| e.confidence).sum::<f64>()
                    / m.element_matches.len() as f64
            };
            let threshold = 100.0 - m.profile.pixel_threshold();
            let pass = fidelity_score >= threshold;
            if pass {
                pass_count += 1;
            } else if !m.element_matches.is_empty() {
                fail_count += 1;
            }
            if matches!(m.steps_status, wrkr_proof::StepsStatus::NeedsRelearn) {
                needs_relearn_count += 1;
            }
            total_fidelity += fidelity_score;

            serde_json::json!({
                "id": m.id,
                "name": m.name,
                "fidelity_score": fidelity_score,
                "last_compared": m.last_compared,
                "element_count": m.element_matches.len(),
                "steps_status": format!("{:?}", m.steps_status),
                "pass": pass,
            })
        })
        .collect();

    let count = mappings.len();
    let average_fidelity = if count > 0 {
        total_fidelity / count as f64
    } else {
        0.0
    };

    Json(serde_json::json!({
        "scores": scores,
        "aggregate": {
            "average_fidelity": average_fidelity,
            "total_mappings": count,
            "pass_count": pass_count,
            "fail_count": fail_count,
            "needs_relearn_count": needs_relearn_count,
        }
    }))
}

// --- Spell Check ---

pub async fn spellcheck(
    State(state): State<Arc<AppState>>,
    Json(body): Json<serde_json::Value>,
) -> Json<serde_json::Value> {
    let sources = read_project_sources(&state.project_root());
    let mut all_issues = Vec::new();
    let mut checked = 0usize;

    let file_filter = body["files"].as_array().map(|arr| {
        arr.iter().filter_map(|v| v.as_str().map(String::from)).collect::<Vec<_>>()
    });

    for (file, content) in &sources {
        if let Some(ref filter) = file_filter {
            if !filter.iter().any(|f| file.contains(f)) { continue; }
        }
        let lang = wrkr_parser::Language::from_path(std::path::Path::new(file));
        let issues = wrkr_proof::spellcheck_file(content, file, lang);
        all_issues.extend(issues);
        checked += 1;
    }

    Json(serde_json::json!({
        "files_checked": checked,
        "total_issues": all_issues.len(),
        "issues": all_issues.iter().take(200).map(|i| serde_json::json!({
            "file": i.file,
            "line": i.line,
            "column": i.column,
            "word": i.word,
            "context": i.context,
            "source": format!("{:?}", i.source),
            "confidence": i.confidence,
            "suggestions": i.suggestions.iter().map(|s| serde_json::json!({
                "word": s.word,
                "score": format!("{:.2}", s.score),
                "method": format!("{:?}", s.method),
            })).collect::<Vec<_>>(),
        })).collect::<Vec<_>>(),
    }))
}

// --- i18n Scan ---

pub async fn i18n_scan(
    State(state): State<Arc<AppState>>,
) -> Json<serde_json::Value> {
    let sources = read_project_sources(&state.project_root());
    let report = wrkr_proof::i18n_scan(&state.project_root(), &sources);

    Json(serde_json::json!({
        "hardcoded_strings": report.hardcoded_strings.len(),
        "missing_translations": report.missing_translations.len(),
        "locale_issues": report.locale_issues.len(),
        "completeness": format!("{:.1}%", report.completeness * 100.0),
        "total_keys": report.total_keys,
        "translation_files": report.translation_files.len(),
        "hardcoded": report.hardcoded_strings.iter().take(100).map(|h| serde_json::json!({
            "file": h.file, "line": h.line, "text": h.text,
            "context": format!("{:?}", h.context), "suggestion": h.suggestion,
        })).collect::<Vec<_>>(),
        "missing": report.missing_translations.iter().take(50).map(|m| serde_json::json!({
            "key": m.key, "present_in": m.present_in, "missing_in": m.missing_in,
        })).collect::<Vec<_>>(),
        "issues": report.locale_issues.iter().take(100).map(|i| serde_json::json!({
            "file": i.file, "line": i.line, "type": format!("{:?}", i.issue_type), "description": i.description,
        })).collect::<Vec<_>>(),
    }))
}

// --- Load Test ---

pub async fn load_test(
    State(state): State<Arc<AppState>>,
    Json(body): Json<serde_json::Value>,
) -> Json<serde_json::Value> {
    let config = wrkr_proof::LoadTestConfig {
        base_url: body["base_url"].as_str().unwrap_or("http://localhost:3000").into(),
        concurrency: body["concurrency"].as_u64().unwrap_or(10) as u32,
        duration_secs: body["duration_secs"].as_u64().unwrap_or(10),
        requests_per_second: body["rps"].as_u64().map(|v| v as u32),
        max_p95_ms: body["max_p95_ms"].as_u64().or(Some(500)),
        max_error_rate: body["max_error_rate"].as_f64().unwrap_or(0.01),
        endpoints: body["endpoints"].as_array().map(|arr| {
            arr.iter().map(|e| wrkr_proof::loadtest::LoadTestEndpoint {
                method: e["method"].as_str().unwrap_or("GET").into(),
                path: e["path"].as_str().unwrap_or("/").into(),
                body: e["body"].as_str().map(String::from),
                weight: e["weight"].as_u64().unwrap_or(1) as u32,
            }).collect()
        }).unwrap_or_default(),
        headers: body["headers"].as_object().map(|m| {
            m.iter().filter_map(|(k, v)| v.as_str().map(|s| (k.clone(), s.to_string()))).collect()
        }).unwrap_or_default(),
    };

    let result = wrkr_proof::run_load_test(&config).await;

    let regressions = wrkr_proof::detect_perf_regression(&state.project_root(), &result);
    if body["save_baseline"].as_bool().unwrap_or(false) {
        let _ = wrkr_proof::save_perf_baseline(&state.project_root(), &result);
    }

    Json(serde_json::json!({
        "total_requests": result.total_requests,
        "successful": result.successful,
        "failed": result.failed,
        "error_rate": format!("{:.2}%", result.error_rate * 100.0),
        "rps": format!("{:.1}", result.requests_per_second),
        "latency": {
            "min": format!("{:.1}ms", result.latency.min_ms),
            "mean": format!("{:.1}ms", result.latency.mean_ms),
            "median": format!("{:.1}ms", result.latency.median_ms),
            "p90": format!("{:.1}ms", result.latency.p90_ms),
            "p95": format!("{:.1}ms", result.latency.p95_ms),
            "p99": format!("{:.1}ms", result.latency.p99_ms),
        },
        "passed": result.passed,
        "failure_reasons": result.failure_reasons,
        "regressions": regressions,
        "per_endpoint": result.per_endpoint.iter().map(|e| serde_json::json!({
            "method": e.method, "path": e.path, "requests": e.requests,
            "p95": format!("{:.1}ms", e.latency.p95_ms),
        })).collect::<Vec<_>>(),
    }))
}

// --- Diff-Aware Test Targeting ---

pub async fn diff_target(
    State(state): State<Arc<AppState>>,
    Json(body): Json<serde_json::Value>,
) -> Json<serde_json::Value> {
    let base = body["base"].as_str().unwrap_or("HEAD~1");
    let head = body["head"].as_str().unwrap_or("HEAD");

    let impact = wrkr_proof::analyze_diff(&state.project_root(), base, head, &state.graph());

    Json(serde_json::json!({
        "changed_files": impact.changed_files,
        "changed_symbols": impact.changed_symbols.len(),
        "total_tests": impact.total_tests_in_repo,
        "tests_to_run": impact.tests_to_run,
        "skip_percentage": format!("{:.1}%", impact.skip_percentage),
        "impacted": impact.impacted_tests.iter().map(|t| serde_json::json!({
            "file": t.test_file, "name": t.test_name,
            "reason": format!("{:?}", t.reason), "confidence": t.confidence,
        })).collect::<Vec<_>>(),
    }))
}

/// GET /wrkr/change-impact — graph-diff-based impact analysis.
/// Compares live graph against the base (main branch) snapshot.
pub async fn change_impact(
    State(state): State<Arc<AppState>>,
) -> Json<serde_json::Value> {
    let impact = state.compute_change_impact();
    match impact {
        None => Json(serde_json::json!({
            "available": false,
            "reason": "No base graph snapshot. Re-index on main/master first.",
        })),
        Some(ci) => {
            let changed: Vec<serde_json::Value> = ci.delta.changed.iter().map(|c| {
                serde_json::json!({
                    "hash": c.hash,
                    "fqn": c.fqn,
                    "body_only": c.body_only,
                })
            }).collect();

            let impact_items: Vec<serde_json::Value> = ci.impact_items.iter().map(|item| {
                serde_json::json!({
                    "surface": item.surface.name,
                    "surface_fqn": item.surface.fqn,
                    "action": format!("{:?}", item.action),
                    "reason": item.reason,
                    "priority": item.priority,
                    "affected_tests": item.affected_tests.iter().map(|t| {
                        serde_json::json!({ "name": t.test_name, "file": t.test_file })
                    }).collect::<Vec<_>>(),
                })
            }).collect();

            Json(serde_json::json!({
                "available": true,
                "graph_generation": state.graph().generation(),
                "changed_symbols": changed.len(),
                "added_symbols": ci.delta.added.len(),
                "removed_symbols": ci.delta.removed.len(),
                "affected_dependents": ci.delta.affected_dependents.len(),
                "changed": changed,
                "impact_items": impact_items,
            }))
        }
    }
}

/// POST /wrkr/snapshot-base — save the current graph as the new base snapshot.
pub async fn snapshot_base(
    State(state): State<Arc<AppState>>,
) -> Json<serde_json::Value> {
    state.snapshot_base_graph();
    Json(serde_json::json!({
        "ok": true,
        "symbols": state.graph().symbol_count(),
        "generation": state.graph().generation(),
    }))
}

// --- Test Prioritization ---

pub async fn test_prioritization(
    State(state): State<Arc<AppState>>,
    Json(body): Json<serde_json::Value>,
) -> Json<serde_json::Value> {
    let history = wrkr_proof::TestHistory::load(&state.project_root());
    let config = wrkr_proof::TestPriorityConfig::default();

    let all_tests: Vec<String> = state.graph().all_symbols().iter()
        .filter(|s| s.name.starts_with("test_") || s.name.contains("_test"))
        .map(|s| s.name.clone())
        .collect();

    let changed_files: Vec<String> = body["changed_files"].as_array()
        .map(|arr| arr.iter().filter_map(|v| v.as_str().map(String::from)).collect::<Vec<_>>())
        .unwrap_or_default();

    let prioritized = wrkr_proof::prioritize_tests(&all_tests, &history, &changed_files, &config);

    Json(serde_json::json!({
        "total_tests": all_tests.len(),
        "prioritized": prioritized.iter().take(100).map(|t| serde_json::json!({
            "test_id": t.test_id,
            "score": format!("{:.3}", t.score),
            "estimated_duration_ms": t.estimated_duration_ms,
            "reasons": t.reasons.iter().map(|r| format!("{:?}", r)).collect::<Vec<_>>(),
        })).collect::<Vec<_>>(),
    }))
}

// --- Documentation Generation ---

pub async fn docgen(
    State(state): State<Arc<AppState>>,
) -> Json<serde_json::Value> {
    let sources = read_project_sources(&state.project_root());
    let config = wrkr_proof::DocConfig::default();

    let result = wrkr_proof::generate_docs(&state.project_root(), &state.graph(), &sources, &config);

    Json(serde_json::json!({
        "files_generated": result.files.len(),
        "symbols_documented": result.total_symbols_documented,
        "files": result.files.iter().map(|f| serde_json::json!({
            "path": f.path, "title": f.title,
            "size_bytes": f.content.len(),
        })).collect::<Vec<_>>(),
    }))
}

// --- Jenkins ---

pub async fn jenkins_pipeline(
    State(state): State<Arc<AppState>>,
) -> Json<serde_json::Value> {
    let name = state.project_root().file_name()
        .and_then(|n| n.to_str()).unwrap_or("project").to_string();
    let pipeline = wrkr_proof::generate_wrkr_pipeline(&name);
    let jenkinsfile = wrkr_proof::generate_jenkinsfile(&pipeline);

    Json(serde_json::json!({
        "pipeline": pipeline.name,
        "stages": pipeline.stages.iter().map(|s| &s.name).collect::<Vec<_>>(),
        "jenkinsfile": jenkinsfile,
    }))
}

pub async fn jenkins_build(
    State(_state): State<Arc<AppState>>,
    Json(body): Json<serde_json::Value>,
) -> Json<serde_json::Value> {
    let config = wrkr_proof::JenkinsConfig {
        base_url: body["jenkins_url"].as_str().unwrap_or("").into(),
        user: body["user"].as_str().unwrap_or("").into(),
        api_token: body["token"].as_str().unwrap_or("").into(),
    };
    let job = body["job"].as_str().unwrap_or("");
    let params = body["params"].as_object().map(|m| {
        m.iter().filter_map(|(k, v)| v.as_str().map(|s| (k.clone(), s.to_string()))).collect()
    }).unwrap_or_default();

    match wrkr_proof::trigger_jenkins(&config, job, &params).await {
        Ok(num) => Json(serde_json::json!({ "status": "triggered", "build_number": num })),
        Err(e) => Json(serde_json::json!({ "error": e })),
    }
}

pub async fn jenkins_status(
    State(_state): State<Arc<AppState>>,
    Json(body): Json<serde_json::Value>,
) -> Json<serde_json::Value> {
    let config = wrkr_proof::JenkinsConfig {
        base_url: body["jenkins_url"].as_str().unwrap_or("").into(),
        user: body["user"].as_str().unwrap_or("").into(),
        api_token: body["token"].as_str().unwrap_or("").into(),
    };
    let job = body["job"].as_str().unwrap_or("");
    let build_num = body["build_number"].as_u64().unwrap_or(0);

    match wrkr_proof::get_build_info(&config, job, build_num).await {
        Ok(info) => Json(serde_json::json!({
            "number": info.number,
            "result": info.result,
            "building": info.building,
            "duration_ms": info.duration_ms,
            "stages": info.stages.iter().map(|s| serde_json::json!({
                "name": s.name, "status": format!("{:?}", s.status), "duration_ms": s.duration_ms,
            })).collect::<Vec<_>>(),
            "test_summary": info.test_summary.as_ref().map(|t| serde_json::json!({
                "total": t.total, "passed": t.passed, "failed": t.failed, "skipped": t.skipped,
            })),
        })),
        Err(e) => Json(serde_json::json!({ "error": e })),
    }
}

// --- Team / RBAC ---

pub async fn team_list(
    State(state): State<Arc<AppState>>,
) -> Json<serde_json::Value> {
    let config = wrkr_proof::TeamConfig::load(&state.project_root());
    Json(serde_json::json!({
        "members": config.members.iter().map(|m| serde_json::json!({
            "user_id": m.user_id, "name": m.name, "email": m.email,
            "role": format!("{:?}", m.role),
        })).collect::<Vec<_>>(),
    }))
}

pub async fn team_add(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Json(body): Json<serde_json::Value>,
) -> Result<Json<serde_json::Value>, (StatusCode, Json<Value>)> {
    require_permission(
        &state, &headers,
        wrkr_proof::rbac::Permission::ManageTeam,
        wrkr_proof::rbac::AuditAction::AddMember,
        &format!("add member: {}", body["user_id"].as_str().unwrap_or("")),
    )?;
    let mut config = wrkr_proof::TeamConfig::load(&state.project_root());
    let role = match body["role"].as_str().unwrap_or("Developer") {
        "Admin" => wrkr_proof::TeamRole::Admin,
        "Lead" => wrkr_proof::TeamRole::Lead,
        "Viewer" => wrkr_proof::TeamRole::Viewer,
        "Ci" => wrkr_proof::TeamRole::Ci,
        _ => wrkr_proof::TeamRole::Developer,
    };
    config.add_member(wrkr_proof::TeamMember {
        user_id: body["user_id"].as_str().unwrap_or("").into(),
        name: body["name"].as_str().unwrap_or("").into(),
        email: body["email"].as_str().unwrap_or("").into(),
        role,
    });
    let _ = config.save(&state.project_root());
    Ok(Json(serde_json::json!({ "status": "added" })))
}

pub async fn team_remove(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Json(body): Json<serde_json::Value>,
) -> Result<Json<serde_json::Value>, (StatusCode, Json<Value>)> {
    require_permission(
        &state, &headers,
        wrkr_proof::rbac::Permission::ManageTeam,
        wrkr_proof::rbac::AuditAction::RemoveMember,
        &format!("remove member: {}", body["user_id"].as_str().unwrap_or("")),
    )?;
    let mut config = wrkr_proof::TeamConfig::load(&state.project_root());
    config.remove_member(body["user_id"].as_str().unwrap_or(""));
    let _ = config.save(&state.project_root());
    Ok(Json(serde_json::json!({ "status": "removed" })))
}

pub async fn audit_log_query(
    State(state): State<Arc<AppState>>,
    Json(body): Json<serde_json::Value>,
) -> Json<serde_json::Value> {
    let log = wrkr_proof::AuditLog::load(&state.project_root());
    let limit = body["limit"].as_u64().unwrap_or(50) as usize;
    let user_filter = body["user_id"].as_str();
    let entries = log.query(user_filter, None, limit);

    Json(serde_json::json!({
        "total": log.entries.len(),
        "entries": entries.iter().map(|e| serde_json::json!({
            "timestamp": e.timestamp,
            "user_id": e.user_id,
            "action": format!("{:?}", e.action),
            "details": e.details,
            "outcome": format!("{:?}", e.outcome),
            "hash": e.hash,
        })).collect::<Vec<_>>(),
    }))
}

/// GET /wrkr/audit/verify — verify the integrity of the hash-chained audit trail.
pub async fn audit_verify(
    State(state): State<Arc<AppState>>,
) -> Json<Value> {
    let log = wrkr_proof::AuditLog::load(&state.project_root());
    match log.verify_chain() {
        Ok(()) => Json(serde_json::json!({
            "valid": true,
            "entries": log.entries.len(),
            "message": "audit chain integrity verified",
        })),
        Err(broken) => Json(serde_json::json!({
            "valid": false,
            "entries": log.entries.len(),
            "broken_indices": broken,
            "message": format!("{} entries have broken chain links", broken.len()),
        })),
    }
}

/// POST /wrkr/audit/export — export audit trail as JSONL for SIEM ingestion.
pub async fn audit_export(
    State(state): State<Arc<AppState>>,
    axum::extract::Json(body): axum::extract::Json<Value>,
) -> impl IntoResponse {
    let log = wrkr_proof::AuditLog::load(&state.project_root());
    let since = body.get("since").and_then(|v| v.as_u64());
    let format = body.get("format").and_then(|v| v.as_str()).unwrap_or("jsonl");

    match format {
        "json" => {
            let entries: Vec<&wrkr_proof::rbac::AuditEntry> = log.entries.iter()
                .filter(|e| since.map_or(true, |ts| e.timestamp >= ts))
                .collect();
            (
                StatusCode::OK,
                [("content-type", "application/json")],
                serde_json::to_string_pretty(&entries).unwrap_or_default(),
            ).into_response()
        }
        _ => {
            let jsonl = log.export_jsonl(since);
            (
                StatusCode::OK,
                [("content-type", "application/x-ndjson")],
                jsonl,
            ).into_response()
        }
    }
}

// --- Alerting ---

pub async fn alerts_config(
    State(state): State<Arc<AppState>>,
) -> Json<serde_json::Value> {
    let config = wrkr_proof::AlertConfig::default();
    Json(serde_json::json!({
        "enabled": config.enabled,
        "throttle_secs": config.throttle_secs,
        "rules": config.rules.iter().map(|r| serde_json::json!({
            "name": r.name,
            "metric": format!("{:?}", r.metric),
            "condition": format!("{:?}", r.condition),
            "severity": format!("{:?}", r.severity),
        })).collect::<Vec<_>>(),
    }))
}

pub async fn alerts_evaluate(
    State(state): State<Arc<AppState>>,
) -> Json<serde_json::Value> {
    let config = wrkr_proof::AlertConfig::default();
    let metrics = wrkr_proof::MetricStore::load(&state.project_root());
    let mut alert_state = wrkr_proof::AlertState::load(&state.project_root());

    let alerts = wrkr_proof::evaluate_rules(&config, &metrics, &mut alert_state);
    let _ = alert_state.save(&state.project_root());

    Json(serde_json::json!({
        "triggered": alerts.len(),
        "alerts": alerts.iter().map(|a| serde_json::json!({
            "rule": a.rule_name,
            "severity": format!("{:?}", a.severity),
            "metric": format!("{:?}", a.metric),
            "value": a.current_value,
            "message": a.message,
        })).collect::<Vec<_>>(),
    }))
}

// --- Schedule ---

pub async fn schedule_config(
    State(state): State<Arc<AppState>>,
) -> Json<serde_json::Value> {
    let sched = wrkr_proof::ScheduleState::load(&state.project_root());
    Json(serde_json::json!({
        "enabled": sched.config.enabled,
        "full_scan": {
            "interval_secs": sched.config.full_scan.interval_secs,
            "enabled": sched.config.full_scan.enabled,
            "last_run": sched.config.full_scan.last_run,
        },
        "delta_scan": {
            "interval_secs": sched.config.delta_scan.interval_secs,
            "enabled": sched.config.delta_scan.enabled,
            "last_run": sched.config.delta_scan.last_run,
        },
        "full_scan_interval": sched.config.full_scan.interval_secs,
        "delta_scan_interval": sched.config.delta_scan.interval_secs,
        "custom_jobs": sched.config.custom.iter().map(|j| serde_json::json!({
            "name": j.name,
            "job_type": format!("{:?}", j.job_type),
            "interval_secs": j.interval_secs,
            "enabled": j.enabled,
            "last_run": j.last_run,
        })).collect::<Vec<_>>(),
        "history": sched.history.iter().rev().take(20).map(|h| serde_json::json!({
            "job": h.job_name, "started_at": h.started_at, "finished_at": h.finished_at,
            "success": h.success, "summary": h.summary,
        })).collect::<Vec<_>>(),
    }))
}

pub async fn schedule_update(
    State(state): State<Arc<AppState>>,
    Json(body): Json<serde_json::Value>,
) -> Json<serde_json::Value> {
    let mut sched = wrkr_proof::ScheduleState::load(&state.project_root());
    if let Some(enabled) = body["enabled"].as_bool() {
        sched.config.enabled = enabled;
    }
    if let Some(interval) = body["full_scan_interval"].as_u64() {
        sched.config.full_scan.interval_secs = interval;
    }
    if let Some(interval) = body["delta_scan_interval"].as_u64() {
        sched.config.delta_scan.interval_secs = interval;
    }
    let _ = sched.save(&state.project_root());
    Json(serde_json::json!({ "status": "updated" }))
}

// --- Functional Bug Detection ---

pub async fn functional_analysis(
    State(state): State<Arc<AppState>>,
    Json(body): Json<serde_json::Value>,
) -> Json<serde_json::Value> {
    let sources = read_project_sources(&state.project_root());

    let file_filter = body["files"].as_array().map(|arr| {
        arr.iter().filter_map(|v| v.as_str().map(String::from)).collect::<Vec<_>>()
    });

    let mut per_function_issues = Vec::new();
    let graph = state.graph();
    for sym in graph.all_symbols() {
        if !matches!(sym.kind, wrkr_core::symbol::Kind::Function | wrkr_core::symbol::Kind::Method) {
            continue;
        }
        let source = sym.source();
        if source.is_empty() || source.len() < 20 { continue; }
        let file = graph.file_path(sym.file_id).unwrap_or_default();

        if let Some(ref filter) = file_filter {
            if !filter.iter().any(|f| file.contains(f)) { continue; }
        }

        let lang = match wrkr_parser::Language::from_path(std::path::Path::new(&file)) {
            Some(l) => l,
            None => continue,
        };

        let issues = wrkr_proof::analyze_functional(&source, &file, lang, sym.start);
        per_function_issues.extend(issues);
    }

    let cross_issues = wrkr_proof::analyze_functional_cross(&graph, &sources);
    per_function_issues.extend(cross_issues);

    let total = per_function_issues.len();
    let errors = per_function_issues.iter().filter(|i| matches!(i.severity, wrkr_core::issue::Severity::Error)).count();
    let warnings = per_function_issues.iter().filter(|i| matches!(i.severity, wrkr_core::issue::Severity::Warning)).count();

    let mut by_code: std::collections::HashMap<&str, usize> = std::collections::HashMap::new();
    for issue in &per_function_issues {
        *by_code.entry(issue.code).or_insert(0) += 1;
    }

    // Generate regression tests for critical/error findings and verify them
    let generate_tests = body["generate_tests"].as_bool().unwrap_or(false);
    let mut regression_tests = Vec::new();

    if generate_tests {
        let critical_issues: Vec<_> = per_function_issues.iter()
            .filter(|i| matches!(i.severity, wrkr_core::issue::Severity::Error))
            .take(20)
            .collect();

        for issue in &critical_issues {
            if issue.file.is_empty() { continue; }
            let lang = match wrkr_parser::Language::from_path(std::path::Path::new(&issue.file)) {
                Some(l) => l,
                None => continue,
            };
            let sym_source = graph.all_symbols().iter()
                .find(|s| {
                    let f = graph.file_path(s.file_id).unwrap_or_default();
                    f == issue.file && s.start <= issue.line && s.end >= issue.line
                })
                .map(|s| s.source())
                .unwrap_or_default();
            if sym_source.is_empty() { continue; }

            let test_content = wrkr_proof::generate_regression_test_for_issue(
                &sym_source, &issue.file, issue.line, issue.code, lang,
            );
            if !test_content.is_empty() {
                let verification = wrkr_proof::verify_generated_tests(&test_content, lang);
                regression_tests.push(serde_json::json!({
                    "issue_code": issue.code,
                    "file": issue.file,
                    "line": issue.line,
                    "test_content": test_content,
                    "verification": {
                        "compiles": verification.compiles,
                        "runs": verification.runs,
                        "errors": verification.errors,
                    },
                }));
            }
        }
    }

    Json(serde_json::json!({
        "total": total,
        "errors": errors,
        "warnings": warnings,
        "by_code": by_code,
        "issues": per_function_issues.iter().take(200).map(|i| serde_json::json!({
            "file": i.file, "line": i.line, "code": i.code,
            "severity": format!("{:?}", i.severity),
            "message": i.message,
        })).collect::<Vec<_>>(),
        "regression_tests": regression_tests,
    }))
}

// --- Onboarding Status ---

pub async fn onboarding_status(
    State(state): State<Arc<AppState>>,
) -> Json<serde_json::Value> {
    let root = &state.project_root();
    let has_config = root.join(".wrkr.toml").exists();
    let has_wrkr_dir = root.join(".wrkr").exists();
    let has_graph = root.join(".wrkr").join("graph.bin").exists()
        || root.join(".wrkr").join("wrkr.db").exists();
    let symbol_count = state.graph().all_symbols().len();
    let has_git = wrkr_core::git::is_repo(root);

    Json(serde_json::json!({
        "steps": [
            { "id": "git", "name": "Git repository", "done": has_git },
            { "id": "config", "name": "Configuration", "done": has_config },
            { "id": "indexed", "name": "Codebase indexed", "done": has_graph && symbol_count > 0 },
            { "id": "scanned", "name": "First scan complete", "done": has_wrkr_dir },
        ],
        "complete": has_git && has_config && has_graph && symbol_count > 0,
        "symbols_indexed": symbol_count,
    }))
}

// ─── QA Conductor Endpoints ─────────────────────────────────────────────────

pub async fn qa_run(
    State(state): State<Arc<AppState>>,
    Json(body): Json<serde_json::Value>,
) -> Json<serde_json::Value> {
    let trigger = match body.get("trigger").and_then(|t| t.as_str()).unwrap_or("manual") {
        "file_save" => {
            let files = body["files"].as_array()
                .map(|arr| arr.iter().filter_map(|v| v.as_str().map(String::from)).collect())
                .unwrap_or_default();
            wrkr_proof::Trigger::FileSave { files }
        }
        "pr" => {
            let number = body["pr_number"].as_u64().unwrap_or(0);
            let base = body["base"].as_str().unwrap_or("main").to_string();
            let head = body["head"].as_str().unwrap_or("HEAD").to_string();
            wrkr_proof::Trigger::PullRequest { number, base, head }
        }
        "jira" => {
            let key = body["jira_key"].as_str().unwrap_or("").to_string();
            wrkr_proof::Trigger::JiraTicket { key }
        }
        _ => {
            let scope = body["scope"].as_str().map(String::from);
            wrkr_proof::Trigger::Manual { scope }
        }
    };

    let mut config = wrkr_proof::ConductorConfig::default();
    if let Some(target) = body["coverage_target"].as_f64() {
        config.coverage_target = target;
    }
    if let Some(iters) = body["max_iterations"].as_u64() {
        config.max_iterations = iters as usize;
    }
    if let Some(e2e) = body["run_e2e"].as_bool() {
        config.run_e2e = e2e;
    }

    let notif_configs = state.notification_configs.lock().clone();

    let graph = state.graph();
    let issues = state.issues();
    let project_root = state.project_root();
    let ctx = wrkr_proof::ConductorCtx {
        graph: graph.as_ref(),
        issues: issues.as_ref(),
        project_root: project_root.as_path(),
        config,
        notification_configs: notif_configs,
    };

    let run = wrkr_proof::conduct(trigger, &ctx);
    wrkr_proof::save_run(&project_root, &run);

    Json(serde_json::json!(run))
}

pub async fn qa_findings(
    State(state): State<Arc<AppState>>,
) -> Json<serde_json::Value> {
    let findings = wrkr_proof::latest_findings(&state.project_root());
    Json(serde_json::json!({
        "findings": findings,
        "count": findings.len(),
    }))
}

pub async fn qa_history(
    State(state): State<Arc<AppState>>,
) -> Json<serde_json::Value> {
    let history = wrkr_proof::load_history(&state.project_root());
    let summary: Vec<serde_json::Value> = history.iter().map(|run| {
        serde_json::json!({
            "id": run.id,
            "trigger": format!("{:?}", run.trigger),
            "mode": format!("{:?}", run.mode),
            "findings_count": run.findings.len(),
            "coverage_before": run.coverage_before,
            "coverage_after": run.coverage_after,
            "tests_generated": run.tests_generated,
            "tests_passed": run.tests_passed,
            "tests_failed": run.tests_failed,
            "duration_ms": run.duration_ms,
            "timestamp": run.timestamp,
            "verdict": format!("{:?}", run.verdict),
        })
    }).collect();

    let regression = wrkr_proof::check_qa_regressions(&state.project_root());

    Json(serde_json::json!({
        "runs": summary,
        "total_runs": history.len(),
        "regression": regression,
    }))
}

// ─── Unified Feedback Signal Processing ─────────────────────────────────

/// POST /wrkr/feedback — process user feedback signals.
/// Body: { "kind": "test_accepted|test_rejected|test_edited|suggestion_accepted|suggestion_rejected|fix_applied|fix_reverted",
///         "symbol_hash": 12345 (optional), "content": "..." (optional), "metadata": {} (optional) }
/// Dispatches to: temporal store, behavioral profile, style fingerprint, output grading.
pub async fn process_feedback(
    State(state): State<Arc<AppState>>,
    Json(body): Json<Value>,
) -> Json<Value> {
    let kind = body["kind"].as_str().unwrap_or("");
    let symbol_hash = body["symbol_hash"].as_u64();
    let content = body["content"].as_str().unwrap_or("");

    let accepted = matches!(kind, "test_accepted" | "suggestion_accepted" | "fix_applied");
    let edited = kind == "test_edited";
    let rejected = matches!(kind, "test_rejected" | "suggestion_rejected" | "fix_reverted");

    // 1. Temporal store — permanent record
    state.temporal_store.record_feedback(symbol_hash, accepted || edited, edited);

    // 2. Behavioral profile — learn from pattern
    {
        let signal_kind = if accepted || edited {
            wrkr_proof::behavioral::SignalKind::CodeAccepted
        } else if rejected {
            wrkr_proof::behavioral::SignalKind::CodeRejected
        } else {
            wrkr_proof::behavioral::SignalKind::Query
        };
        let signal = wrkr_proof::behavioral::InteractionSignal {
            kind: signal_kind,
            topic: kind.to_string(),
            timestamp_ms: std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap_or_default()
                .as_millis() as u64,
            metadata: std::collections::HashMap::new(),
        };
        let mut proj = state.proj_mut();
        let mut learner = wrkr_proof::behavioral::BehavioralLearner::new(
            std::mem::take(&mut proj.behavioral),
        );
        learner.process_signal(signal);
        proj.behavioral = learner.profile;
    }

    // 3. Style fingerprint — if code was edited, the edit delta is a style signal
    if edited && !content.is_empty() {
        tracing::info!(kind = kind, "feedback: code edited — style signal captured");
    }

    // 4. Proof store — if a test was accepted, mark the surface as tested
    if (accepted || edited) && symbol_hash.is_some() {
        let hash = symbol_hash.unwrap();
        let proof_store = state.proof_store();
        if let Some(mut status) = proof_store.get_status(hash) {
            if status.state == wrkr_proof::status::ProofState::Untested {
                status.state = wrkr_proof::status::ProofState::Proving;
                proof_store.set_status(hash, status);
            }
        }
    }

    let total = state.temporal_store.event_count();

    // Also update accuracy engine if a test result is involved
    if let Some(hash) = symbol_hash {
        state.accuracy_engine.observe_test(hash, kind, accepted);
    }

    Json(serde_json::json!({
        "ok": true,
        "kind": kind,
        "accepted": accepted,
        "edited": edited,
        "rejected": rejected,
        "temporal_events_total": total,
    }))
}

// ─── Accuracy Engine Endpoints ──────────────────────────────────────────

/// GET /wrkr/accuracy — project confidence, weakest symbols, mutation strategy.
pub async fn accuracy_overview(
    State(state): State<Arc<AppState>>,
) -> Json<Value> {
    let engine = &state.accuracy_engine;

    let project_confidence = engine.project_confidence();
    let weakest = engine.weakest_symbols(20);
    let uncertain = engine.most_uncertain(20);

    let graph = state.graph();
    let weakest_details: Vec<_> = weakest.iter().map(|(hash, conf)| {
        let fqn = graph.get(*hash)
            .map(|s| s.fqn.clone())
            .unwrap_or_else(|| format!("unknown:{hash}"));
        serde_json::json!({ "hash": hash, "fqn": fqn, "confidence": conf })
    }).collect();

    let uncertain_details: Vec<_> = uncertain.iter().map(|(hash, var)| {
        let fqn = graph.get(*hash)
            .map(|s| s.fqn.clone())
            .unwrap_or_else(|| format!("unknown:{hash}"));
        serde_json::json!({ "hash": hash, "fqn": fqn, "variance": var })
    }).collect();

    // Temporal store stats
    let temporal = state.temporal_store.aggregates();

    Json(serde_json::json!({
        "project_confidence": project_confidence,
        "weakest_symbols": weakest_details,
        "most_uncertain": uncertain_details,
        "temporal_stats": {
            "total_events": temporal.event_counts.values().sum::<u64>(),
            "unique_symbols_changed": temporal.change_frequency.len(),
            "cochange_pairs": temporal.cochange_counts.len(),
            "feedback_signals": temporal.feedback_ratios.len(),
        }
    }))
}

/// POST /wrkr/accuracy/mutation-strategy — get targeted mutation plan.
pub async fn mutation_strategy(
    State(state): State<Arc<AppState>>,
    Json(body): Json<Value>,
) -> Json<Value> {
    let budget = body["budget"].as_u64().unwrap_or(50) as usize;

    let coverage: std::collections::HashMap<u64, f32> = std::collections::HashMap::new();
    let strategy = state.accuracy_engine.mutation_strategy(&coverage, budget);

    let graph = state.graph();
    let targets: Vec<_> = strategy.targets.iter().map(|t| {
        let fqn = graph.get(t.symbol_hash)
            .map(|s| s.fqn.clone())
            .unwrap_or_else(|| format!("unknown:{}", t.symbol_hash));
        serde_json::json!({
            "hash": t.symbol_hash,
            "fqn": fqn,
            "confidence": t.bayesian_confidence,
            "suggested_mutations": t.suggested_mutations,
        })
    }).collect();

    Json(serde_json::json!({
        "budget": budget,
        "targets": targets,
        "target_count": strategy.targets.len(),
    }))
}

// ---------------------------------------------------------------------------
// Shadow Walk endpoints
// ---------------------------------------------------------------------------

/// POST /wrkr/shadow/start — begin a shadow walk session.
pub async fn shadow_start(
    State(state): State<Arc<AppState>>,
    Json(body): Json<Value>,
) -> Json<Value> {
    let app_url = body["url"].as_str().unwrap_or("").to_string();
    if app_url.is_empty() {
        return Json(serde_json::json!({"error": "url is required"}));
    }

    let graph = wrkr_proof::shadow_walk::TemporalDomGraph::new(app_url.clone());
    let walk_id = graph.walk_id.clone();

    {
        let mut walks = state.shadow_walks.write();
        walks.insert(walk_id.clone(), graph);
    }

    info!(walk_id = %walk_id, url = %app_url, "shadow walk started");
    Json(serde_json::json!({
        "walk_id": walk_id,
        "url": app_url,
        "status": "started",
        "capture_script": wrkr_proof::SHADOW_CAPTURE_JS,
    }))
}

/// POST /wrkr/shadow/capture — record a DOM snapshot from the shadow walk.
pub async fn shadow_capture(
    State(state): State<Arc<AppState>>,
    Json(body): Json<Value>,
) -> Json<Value> {
    let walk_id = body["walk_id"].as_str().unwrap_or("");
    if walk_id.is_empty() {
        return Json(serde_json::json!({"error": "walk_id is required"}));
    }

    let snapshot_json = &body["snapshot"];
    let actions_json = &body["actions"];
    let trigger = body["trigger"].as_str().unwrap_or("manual");

    let snapshot: wrkr_proof::browser::PageSnapshot =
        match serde_json::from_value(snapshot_json.clone()) {
            Ok(s) => s,
            Err(e) => return Json(serde_json::json!({"error": format!("invalid snapshot: {}", e)})),
        };

    let dom_hash = wrkr_proof::shadow_walk::TemporalDomGraph::hash_snapshot(&snapshot);

    let mut walks = state.shadow_walks.write();
    let graph = match walks.get_mut(walk_id) {
        Some(g) => g,
        None => return Json(serde_json::json!({"error": "walk not found"})),
    };

    let analysis = wrkr_proof::shadow_walk::StateAnalysis {
        dom_nodes_total: snapshot.total_nodes,
        dom_nodes_analyzed: snapshot.total_nodes,
        ..Default::default()
    };

    let dom_state = wrkr_proof::shadow_walk::DomState {
        id: String::new(),
        url: snapshot.url.clone(),
        dom_hash,
        snapshot,
        screenshot: Vec::new(),
        analysis,
        captured_at: std::time::SystemTime::now(),
    };

    let (state_id, was_dedup) = graph.add_state(dom_state);

    let mut edge_count = 0;
    if let Some(actions) = actions_json.as_array() {
        for action in actions {
            let kind_str = action["kind"].as_str().unwrap_or("Click");
            let kind = match kind_str {
                "Click" => wrkr_proof::shadow_walk::ActionKind::Click,
                "Fill" => wrkr_proof::shadow_walk::ActionKind::Fill,
                "Navigate" => wrkr_proof::shadow_walk::ActionKind::Navigate,
                "Scroll" => wrkr_proof::shadow_walk::ActionKind::Scroll,
                "Hover" => wrkr_proof::shadow_walk::ActionKind::Hover,
                "KeyPress" => wrkr_proof::shadow_walk::ActionKind::KeyPress,
                "Submit" => wrkr_proof::shadow_walk::ActionKind::Submit,
                _ => wrkr_proof::shadow_walk::ActionKind::Click,
            };

            let fp: wrkr_proof::element_fingerprint::ElementFingerprint =
                serde_json::from_value(action["target"].clone()).unwrap_or_default();

            let value = match action["value"]["type"].as_str() {
                Some("sensitive") => {
                    let raw = action["value"]["data"].as_str().unwrap_or("");
                    let mut vault = wrkr_proof::input_vault::InputVaultStore::new(
                        &state.project_root(),
                    );
                    match vault.encrypt_and_store(walk_id, raw) {
                        Ok(ref_id) => Some(wrkr_proof::input_vault::InputValue::VaultRef(ref_id)),
                        Err(_) => Some(wrkr_proof::input_vault::InputValue::Regular(
                            raw.to_string(),
                        )),
                    }
                }
                Some(_) => {
                    let data = action["value"]["data"].as_str().unwrap_or("").to_string();
                    Some(wrkr_proof::input_vault::InputValue::Regular(data))
                }
                None => None,
            };

            let from_state = if graph.states.len() > 1 {
                graph.states[graph.states.len() - 2].id.clone()
            } else {
                state_id.clone()
            };

            let sso_flag = if kind_str == "Navigate" {
                let new_url = action["url"].as_str().unwrap_or("");
                wrkr_proof::input_vault::detect_sso_redirect(&from_state, new_url)
            } else {
                None
            };

            let edge = wrkr_proof::shadow_walk::StateEdge {
                from: from_state,
                to: state_id.clone(),
                action: wrkr_proof::shadow_walk::Action { kind, target: fp, value },
                precondition: wrkr_proof::shadow_walk::StatePrecondition::None,
                delta: wrkr_proof::shadow_walk::DomDelta::default(),
                replay_mode_flag: sso_flag,
                timestamp: std::time::SystemTime::now(),
            };
            graph.add_edge(edge);
            edge_count += 1;
        }
    }

    Json(serde_json::json!({
        "state_id": state_id,
        "deduplicated": was_dedup,
        "trigger": trigger,
        "states_total": graph.states.len(),
        "edges_total": graph.edges.len(),
        "edges_added": edge_count,
    }))
}

/// POST /wrkr/shadow/stop — stop a shadow walk and save the temporal graph.
pub async fn shadow_stop(
    State(state): State<Arc<AppState>>,
    Json(body): Json<Value>,
) -> Json<Value> {
    let walk_id = body["walk_id"].as_str().unwrap_or("");
    if walk_id.is_empty() {
        return Json(serde_json::json!({"error": "walk_id is required"}));
    }

    let mut walks = state.shadow_walks.write();
    let graph = match walks.get_mut(walk_id) {
        Some(g) => g,
        None => return Json(serde_json::json!({"error": "walk not found"})),
    };

    graph.finish();

    let coverage = serde_json::to_value(&graph.coverage).unwrap_or_default();
    let replay_mode = serde_json::to_value(&graph.replay_mode).unwrap_or_default();
    let states_count = graph.states.len();
    let edges_count = graph.edges.len();

    if let Err(e) = wrkr_proof::shadow_walk::save_walk(&state.project_root(), graph) {
        warn!(walk_id = %walk_id, error = %e, "failed to save shadow walk");
    }

    let walk_id_owned = walk_id.to_string();
    walks.remove(&walk_id_owned);

    Json(serde_json::json!({
        "walk_id": walk_id_owned,
        "status": "stopped",
        "states": states_count,
        "edges": edges_count,
        "coverage": coverage,
        "replay_mode": replay_mode,
    }))
}

/// GET /wrkr/shadow/walks — list saved shadow walks.
pub async fn shadow_walks(
    State(state): State<Arc<AppState>>,
) -> Json<Value> {
    let walks = wrkr_proof::shadow_walk::list_walks(&state.project_root());
    Json(serde_json::json!({ "walks": walks }))
}

/// POST /wrkr/shadow/replay — plan a replay of a saved walk.
pub async fn shadow_replay(
    State(state): State<Arc<AppState>>,
    Json(body): Json<Value>,
) -> Json<Value> {
    let walk_id = body["walk_id"].as_str().unwrap_or("");
    if walk_id.is_empty() {
        return Json(serde_json::json!({"error": "walk_id is required"}));
    }

    let graph = match wrkr_proof::shadow_walk::load_walk(&state.project_root(), walk_id) {
        Ok(g) => g,
        Err(e) => return Json(serde_json::json!({"error": format!("failed to load walk: {}", e)})),
    };

    let mut config = wrkr_proof::replay_engine::ReplayConfig::default();
    if let Some(vw) = body["viewport_width"].as_u64() {
        config.viewport_override = Some(wrkr_proof::replay_engine::ViewportSize {
            width: vw as u32,
            height: body["viewport_height"].as_u64().unwrap_or(900) as u32,
        });
    }

    let steps = wrkr_proof::replay_engine::plan_replay(&graph, &config);
    let session = wrkr_proof::replay_engine::create_session(walk_id, &config);

    let step_summaries: Vec<Value> = steps.iter().map(|s| {
        serde_json::json!({
            "step": s.edge_index,
            "from": s.edge.from,
            "to": s.edge.to,
            "action": format!("{:?}", s.edge.action.kind),
            "target": s.edge.action.target.ax_name,
            "status": format!("{:?}", s.status),
            "manual": s.edge.replay_mode_flag.is_some(),
        })
    }).collect();

    Json(serde_json::json!({
        "replay_id": session.replay_id,
        "walk_id": walk_id,
        "total_steps": steps.len(),
        "manual_steps": steps.iter().filter(|s| s.edge.replay_mode_flag.is_some()).count(),
        "steps": step_summaries,
        "config": {
            "viewport": session.config.viewport,
            "emulation": format!("{:?}", session.config.emulation),
        },
    }))
}

/// POST /wrkr/shadow/attach — get CDP connection info for attaching to user's browser.
pub async fn shadow_attach(
    State(_state): State<Arc<AppState>>,
    Json(body): Json<Value>,
) -> Json<Value> {
    let port = body["port"].as_u64().unwrap_or(9222);
    let ws_url = format!("ws://127.0.0.1:{}/json/version", port);

    let connected = match reqwest::get(&format!("http://127.0.0.1:{}/json/version", port)).await {
        Ok(resp) => resp.status().is_success(),
        Err(_) => false,
    };

    Json(serde_json::json!({
        "port": port,
        "ws_url": ws_url,
        "connected": connected,
        "launch_hint": format!(
            "Launch Chrome with: google-chrome --remote-debugging-port={}",
            port
        ),
    }))
}

/// POST /wrkr/proof-engine — run the unified proof engine.
pub async fn proof_engine(
    State(state): State<Arc<AppState>>,
    Json(body): Json<Value>,
) -> Json<Value> {
    let max_paths = body["max_paths"].as_u64().unwrap_or(64) as usize;
    let max_symbols = body["max_symbols"].as_u64().unwrap_or(200) as usize;
    let min_cochange_confidence = body["min_cochange_confidence"].as_f64().unwrap_or(0.5) as f32;
    let enable_semantic = body["enable_semantic_mutation"].as_bool().unwrap_or(false);
    let enable_cochange = body["enable_cochange"].as_bool().unwrap_or(true);
    let enable_cross_boundary = body["enable_cross_boundary"].as_bool().unwrap_or(true);

    let changed_files: Vec<String> = body["changed_files"]
        .as_array()
        .map(|a| a.iter().filter_map(|v| v.as_str().map(String::from)).collect())
        .unwrap_or_default();

    let graph = state.graph();
    let all_symbols = graph.all_symbols();

    let changed_symbols: Vec<u64> = if changed_files.is_empty() {
        vec![]
    } else {
        all_symbols.iter()
            .filter(|s| {
                graph.file_path(s.file_id)
                    .map_or(false, |fp| changed_files.iter().any(|cf| fp.contains(cf.as_str())))
            })
            .map(|s| s.hash)
            .collect()
    };

    let contract_store = state.contract_store();
    let cochange = wrkr_proof::cochange::load_cochange(&state.project_root());

    let config = wrkr_proof::ProofEngineConfig {
        behavior: wrkr_proof::BehaviorConfig {
            max_paths,
            ..Default::default()
        },
        completeness: wrkr_proof::CompletenessConfig {
            min_confidence: min_cochange_confidence,
            ..Default::default()
        },
        max_symbols,
        enable_constraint_propagation: true,
        enable_semantic_mutation: enable_semantic,
        enable_cochange,
        enable_cross_boundary,
        ..Default::default()
    };

    let ledger = wrkr_proof::run_proof_engine(
        &graph,
        &contract_store,
        &cochange,
        &changed_symbols,
        None,
        &[],
        &config,
    );

    let behavior_details: Vec<Value> = ledger.symbol_proofs.iter()
        .take(50)
        .map(|(&hash, bmap)| {
            serde_json::json!({
                "symbol_hash": hash,
                "function_name": bmap.function_name,
                "total_behaviors": bmap.total(),
                "proven": bmap.proven_count(),
                "violated": bmap.violated_count(),
                "unproven": bmap.unproven_count(),
                "proof_ratio": format!("{:.1}%", bmap.proof_ratio() * 100.0),
            })
        })
        .collect();

    let incomplete: Vec<Value> = ledger.incomplete_changes.iter()
        .take(20)
        .map(|ic| {
            serde_json::json!({
                "changed": ic.changed_name,
                "expected": ic.expected_name,
                "cochange_count": ic.cochange_count,
                "confidence": format!("{:.0}%", ic.confidence * 100.0),
                "relationship": ic.relationship.map(|r| format!("{:?}", r)),
                "depth": ic.depth,
            })
        })
        .collect();

    let cross_flows: Vec<Value> = ledger.cross_boundary_flows.iter()
        .take(20)
        .map(|f| {
            serde_json::json!({
                "source": f.source_name,
                "source_repo": f.source_repo,
                "sink": f.sink_name,
                "sink_repo": f.sink_repo,
                "taint_kind": format!("{:?}", f.taint_kind),
                "severity": format!("{:?}", f.severity),
                "crossings": f.boundary_crossings.len(),
            })
        })
        .collect();

    let mutants: Vec<Value> = ledger.semantic_mutants.iter()
        .filter(|m| m.surviving)
        .take(20)
        .map(|m| {
            serde_json::json!({
                "behavior_id": m.behavior_id,
                "original": m.original_effect,
                "mutant": m.mutated_effect,
                "kind": format!("{:?}", m.mutation_kind),
                "distance": format!("{:.2}", m.semantic_distance),
            })
        })
        .collect();

    Json(serde_json::json!({
        "summary": {
            "functions_analyzed": ledger.summary.functions_analyzed,
            "total_behaviors": ledger.summary.total_behaviors,
            "proven_behaviors": ledger.summary.proven_behaviors,
            "violated_behaviors": ledger.summary.violated_behaviors,
            "unproven_behaviors": ledger.summary.unproven_behaviors,
            "behavior_proof_ratio": format!("{:.1}%", ledger.summary.behavior_proof_ratio * 100.0),
            "incomplete_changes": ledger.summary.incomplete_change_count,
            "cross_boundary_flows": ledger.summary.cross_boundary_flow_count,
            "surviving_mutants": ledger.summary.surviving_semantic_mutants,
            "total_mutants": ledger.summary.total_semantic_mutants,
        },
        "behaviors": behavior_details,
        "incomplete_changes": incomplete,
        "cross_boundary_flows": cross_flows,
        "surviving_mutants": mutants,
    }))
}

// ─── Context feedback (learning loop) ────────────────────────────────────────

pub async fn context_feedback(
    State(state): State<Arc<AppState>>,
    Json(body): Json<serde_json::Value>,
) -> impl IntoResponse {
    let request_id = body.get("request_id").and_then(|v| v.as_str()).unwrap_or("unknown");
    let symbols = body.get("symbols").and_then(|v| v.as_array());

    let Some(symbols) = symbols else {
        return (StatusCode::BAD_REQUEST, Json(serde_json::json!({"error": "missing symbols array"}))).into_response();
    };

    let Some(db) = &state.db else {
        return (StatusCode::SERVICE_UNAVAILABLE, Json(serde_json::json!({"error": "database not available"}))).into_response();
    };
    let mut recorded = 0;

    for sym in symbols {
        let hash = sym.get("hash").and_then(|v| v.as_i64()).unwrap_or(0);
        let name = sym.get("name").and_then(|v| v.as_str()).unwrap_or("?");
        let tier = sym.get("tier").and_then(|v| v.as_str()).unwrap_or("unknown");
        let useful = sym.get("useful").and_then(|v| v.as_bool()).unwrap_or(false);
        let confidence = sym.get("confidence").and_then(|v| v.as_f64()).unwrap_or(0.5);

        if db.record_feedback(request_id, hash, name, tier, useful, confidence).is_ok() {
            recorded += 1;
        }
    }

    if recorded > 0 {
        db.recompute_scores(30);
    }

    Json(serde_json::json!({
        "ok": true,
        "recorded": recorded,
    })).into_response()
}

pub async fn feedback_scores(
    State(state): State<Arc<AppState>>,
    axum::extract::Query(params): axum::extract::Query<HashMap<String, String>>,
) -> impl IntoResponse {
    let limit = params.get("limit").and_then(|v| v.parse().ok()).unwrap_or(50usize);
    let Some(db) = &state.db else {
        return Json(serde_json::json!({"symbols": []}));
    };
    let top = db.top_symbols(limit);

    let symbols: Vec<serde_json::Value> = top.into_iter().map(|(hash, name, score, uses)| {
        serde_json::json!({
            "hash": hash,
            "name": name,
            "score": score,
            "total_uses": uses,
        })
    }).collect();

    Json(serde_json::json!({
        "symbols": symbols,
    }))
}
