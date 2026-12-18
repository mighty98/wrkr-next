//! Cross-Service API Contract Matching — Layer 5 of the Quality Engine.
//!
//! Detects mismatches between API route definitions and HTTP client calls
//! across different parts of a monorepo (or within the same project).
//!
//! Signals used for discovery:
//! 1. URL path matching between route handlers and fetch/axios/http calls
//! 2. Shared type imports (same type used by both API and client)
//! 3. OpenAPI/Swagger/GraphQL spec files as explicit contracts

use crate::apitestgen::{self, ApiParam, ApiRoute, HttpMethod, ParamLocation};
use wrkr_core::graph::Graph;
use wrkr_core::issue::{AnalysisLevel, Category, Issue, Severity};
use wrkr_core::symbol::Kind;
use wrkr_parser::Language;
use std::collections::HashMap;
use std::path::Path;
use tree_sitter::Parser;

/// A detected HTTP client call in frontend/consumer code.
#[derive(Debug, Clone)]
pub struct HttpClientCall {
    pub method: HttpMethod,
    pub url_pattern: String,
    pub body_fields: Vec<String>,
    pub expected_response_fields: Vec<String>,
    pub file_path: String,
    pub line: u32,
    pub caller_name: String,
}

/// A mismatch between a route definition and a client call.
#[derive(Debug, Clone)]
pub struct CrossServiceIssue {
    pub kind: CrossServiceIssueKind,
    pub route_file: String,
    pub route_line: u32,
    pub client_file: String,
    pub client_line: u32,
    pub description: String,
}

#[derive(Debug, Clone, PartialEq)]
pub enum CrossServiceIssueKind {
    FieldMismatch,
    MethodMismatch,
    MissingRequiredParam,
    OrphanRoute,
    OrphanClientCall,
    TypeMismatch,
    ResponseShapeMismatch,
}

/// Extract HTTP client calls from source code.
///
/// Uses a two-pass approach:
/// 1. Build a string constant map (variable → resolved URL) for indirect URL tracking
/// 2. Extract calls, resolving indirect URLs from the constant map
pub fn extract_client_calls(source: &str, lang: Language, file_path: &str) -> Vec<HttpClientCall> {
    let mut calls = Vec::new();

    // Pass 1: Build string constant map for indirect URL resolution
    let string_constants = build_string_constant_map(source);

    // Pass 2: Multiline-aware extraction — join continuation lines
    let joined_lines = join_continuation_lines(source);

    for (line_num, line) in joined_lines.iter().enumerate() {
        let ln = (line_num + 1) as u32;
        let trimmed = line.trim();

        if let Some(mut call) = parse_fetch_call(trimmed, lang, file_path, ln) {
            resolve_indirect_url(&mut call, &string_constants);
            calls.push(call);
        } else if let Some(mut call) = parse_axios_call(trimmed, lang, file_path, ln) {
            resolve_indirect_url(&mut call, &string_constants);
            calls.push(call);
        } else if let Some(mut call) = parse_http_client_call(trimmed, lang, file_path, ln) {
            resolve_indirect_url(&mut call, &string_constants);
            calls.push(call);
        }
    }

    calls
}

/// Join lines that are continuations of a call expression (e.g. multiline fetch).
/// Collapses `fetch("/url", {\n  method: "POST",\n  body: {...}\n})` into one line.
fn join_continuation_lines(source: &str) -> Vec<String> {
    let lines: Vec<&str> = source.lines().collect();
    let mut result: Vec<String> = Vec::new();
    let mut i = 0;

    while i < lines.len() {
        let trimmed = lines[i].trim();

        // If this line has an HTTP call keyword and unclosed parens/braces,
        // join with subsequent lines until balanced
        let has_call = trimmed.contains("fetch(") || trimmed.contains("fetch (")
            || trimmed.contains("axios.") || trimmed.contains("requests.")
            || trimmed.contains("httpx.") || trimmed.contains("http.Get(")
            || trimmed.contains("http.Post(") || trimmed.contains("http.NewRequest(")
            || trimmed.contains("api.get(") || trimmed.contains("api.post(")
            || trimmed.contains("client.get(") || trimmed.contains("client.post(");

        if has_call {
            let mut combined = lines[i].to_string();
            let mut depth_paren = count_char(&combined, '(') as i32 - count_char(&combined, ')') as i32;
            let mut depth_brace = count_char(&combined, '{') as i32 - count_char(&combined, '}') as i32;
            let mut j = i + 1;

            while (depth_paren > 0 || depth_brace > 0) && j < lines.len() && j < i + 20 {
                combined.push(' ');
                combined.push_str(lines[j].trim());
                depth_paren += count_char(lines[j], '(') as i32 - count_char(lines[j], ')') as i32;
                depth_brace += count_char(lines[j], '{') as i32 - count_char(lines[j], '}') as i32;
                j += 1;
            }
            result.push(combined);
            i = j;
        } else {
            result.push(lines[i].to_string());
            i += 1;
        }
    }

    result
}

fn count_char(s: &str, c: char) -> usize {
    s.chars().filter(|&ch| ch == c).count()
}

/// Build a map of variable → string value from constant assignments.
/// Handles: `const url = "/api/users"`, `const BASE = "/api"`, `url = BASE + "/users"`
fn build_string_constant_map(source: &str) -> HashMap<String, String> {
    let mut constants: HashMap<String, String> = HashMap::new();

    for line in source.lines() {
        let trimmed = line.trim();

        // const/let/var NAME = "string"
        // NAME = "string"
        // NAME := "string"
        for pattern in &["const ", "let ", "var ", "val "] {
            if let Some(rest) = trimmed.strip_prefix(pattern) {
                if let Some((name, value)) = parse_string_assignment(rest) {
                    constants.insert(name, value);
                }
            }
        }

        // Direct assignment: name = "string" or name := "string"
        if let Some(eq_pos) = trimmed.find(" = ").or_else(|| trimmed.find(" := ")) {
            let sep_len = if trimmed[eq_pos..].starts_with(" := ") { 4 } else { 3 };
            let name = trimmed[..eq_pos].trim().split_whitespace().last().unwrap_or("").to_string();
            let rhs = trimmed[eq_pos + sep_len..].trim();
            if let Some(val) = extract_string_or_concat(rhs, &constants) {
                if !name.is_empty() {
                    constants.insert(name, val);
                }
            }
        }
    }

    constants
}

fn parse_string_assignment(text: &str) -> Option<(String, String)> {
    // NAME = "value" or NAME: string = "value"
    let eq_pos = text.find(" = ").or_else(|| text.find(" := "))?;
    let sep_len = if text[eq_pos..].starts_with(" := ") { 4 } else { 3 };
    let name_part = text[..eq_pos].trim();
    let name = name_part.split(':').next()?.trim().to_string();
    let rhs = text[eq_pos + sep_len..].trim();

    if let Some(val) = extract_simple_string(rhs) {
        return Some((name, val));
    }
    None
}

fn extract_string_or_concat(text: &str, constants: &HashMap<String, String>) -> Option<String> {
    // "literal" or VAR + "literal" or `${VAR}/path`
    if let Some(val) = extract_simple_string(text) {
        return Some(val);
    }

    // Concatenation: BASE + "/path"
    if text.contains('+') {
        let parts: Vec<&str> = text.split('+').collect();
        let mut result = String::new();
        for part in parts {
            let part = part.trim().trim_end_matches(';');
            if let Some(val) = extract_simple_string(part) {
                result.push_str(&val);
            } else if let Some(val) = constants.get(part.trim()) {
                result.push_str(val);
            } else {
                return None;
            }
        }
        if !result.is_empty() {
            return Some(result);
        }
    }

    // f-string / template literal with known variables
    if text.starts_with('f') || text.starts_with('`') {
        if let Some(val) = extract_simple_string(text.trim_start_matches('f')) {
            return Some(val);
        }
    }

    None
}

fn extract_simple_string(text: &str) -> Option<String> {
    let text = text.trim().trim_end_matches(';');
    for delim in ['"', '\'', '`'] {
        if text.starts_with(delim) {
            if let Some(end) = text[1..].find(delim) {
                return Some(text[1..1 + end].to_string());
            }
        }
    }
    None
}

/// Resolve indirect URLs: if the call URL is a variable name, look it up.
fn resolve_indirect_url(call: &mut HttpClientCall, constants: &HashMap<String, String>) {
    if call.url_pattern.is_empty() || call.url_pattern.starts_with('/') || call.url_pattern.contains("://") {
        return;
    }
    // The url_pattern might be a variable name — look it up
    if let Some(resolved) = constants.get(&call.url_pattern) {
        call.url_pattern = normalize_url_pattern(resolved);
    }
}

fn parse_fetch_call(line: &str, _lang: Language, file_path: &str, ln: u32) -> Option<HttpClientCall> {
    // fetch("/api/users", { method: "POST", body: JSON.stringify({ name, email }) })
    // fetch(`/api/users/${id}`)
    if !line.contains("fetch(") && !line.contains("fetch (") {
        return None;
    }

    let url = extract_url_from_call(line)?;
    let method = extract_method_from_options(line).unwrap_or(HttpMethod::Get);
    let body_fields = extract_body_fields(line);
    let response_fields = extract_response_field_access(line);

    Some(HttpClientCall {
        method,
        url_pattern: normalize_url_pattern(&url),
        body_fields,
        expected_response_fields: response_fields,
        file_path: file_path.to_string(),
        line: ln,
        caller_name: String::new(),
    })
}

fn parse_axios_call(line: &str, _lang: Language, file_path: &str, ln: u32) -> Option<HttpClientCall> {
    // Generic pattern: any <object>.get/post/put/delete/patch("url-like-string")
    // Covers axios, http, httpClient, api, client, request, service, this.http, etc.
    // No framework-specific list needed — just detect .<verb>( followed by a URL argument.
    let http_verbs = [
        (".get(", HttpMethod::Get),
        (".post(", HttpMethod::Post),
        (".put(", HttpMethod::Put),
        (".delete(", HttpMethod::Delete),
        (".patch(", HttpMethod::Patch),
        (".head(", HttpMethod::Get),
        (".options(", HttpMethod::Get),
        (".request(", HttpMethod::Get),
    ];

    for (verb_pattern, default_method) in &http_verbs {
        if let Some(pos) = line.find(verb_pattern) {
            let after = &line[pos + verb_pattern.len()..];
            // The first argument must look like a URL: starts with / or ' or " containing /
            if let Some(url) = extract_url_from_call(after).or_else(|| extract_url_from_call(line)) {
                if url.starts_with('/') || url.contains("://") || url.contains("/api") || url.contains("/v1") || url.contains("/v2") {
                    let method = if *verb_pattern == ".request(" {
                        extract_method_from_options(line).unwrap_or(default_method.clone())
                    } else {
                        default_method.clone()
                    };

                    return Some(HttpClientCall {
                        method,
                        url_pattern: normalize_url_pattern(&url),
                        body_fields: extract_body_fields(line),
                        expected_response_fields: extract_response_field_access(line),
                        file_path: file_path.to_string(),
                        line: ln,
                        caller_name: String::new(),
                    });
                }
            }
        }
    }

    None
}

fn parse_http_client_call(line: &str, lang: Language, file_path: &str, ln: u32) -> Option<HttpClientCall> {
    match lang {
        Language::Python => {
            // requests.get("/api/users"), requests.post("/api/users", json={...})
            let patterns = [
                ("requests.get(", HttpMethod::Get), ("requests.post(", HttpMethod::Post),
                ("requests.put(", HttpMethod::Put), ("requests.delete(", HttpMethod::Delete),
                ("httpx.get(", HttpMethod::Get), ("httpx.post(", HttpMethod::Post),
            ];
            for (pattern, method) in &patterns {
                if line.contains(pattern) {
                    let url = extract_url_from_call(line)?;
                    return Some(HttpClientCall {
                        method: *method,
                        url_pattern: normalize_url_pattern(&url),
                        body_fields: extract_body_fields(line),
                        expected_response_fields: Vec::new(),
                        file_path: file_path.to_string(),
                        line: ln,
                        caller_name: String::new(),
                    });
                }
            }
        }
        Language::Go => {
            // http.Get("/api/users"), http.Post("/api/users", ...)
            if line.contains("http.Get(") || line.contains("http.NewRequest(") {
                let url = extract_url_from_call(line)?;
                let method = if line.contains("\"POST\"") { HttpMethod::Post }
                    else if line.contains("\"PUT\"") { HttpMethod::Put }
                    else if line.contains("\"DELETE\"") { HttpMethod::Delete }
                    else { HttpMethod::Get };
                return Some(HttpClientCall {
                    method,
                    url_pattern: normalize_url_pattern(&url),
                    body_fields: extract_body_fields(line),
                    expected_response_fields: Vec::new(),
                    file_path: file_path.to_string(),
                    line: ln,
                    caller_name: String::new(),
                });
            }
        }
        Language::Java => {
            // HttpClient, RestTemplate, WebClient
            if line.contains(".getForObject(") || line.contains(".exchange(") || line.contains(".retrieve()") {
                let url = extract_url_from_call(line)?;
                return Some(HttpClientCall {
                    method: HttpMethod::Get,
                    url_pattern: normalize_url_pattern(&url),
                    body_fields: Vec::new(),
                    expected_response_fields: Vec::new(),
                    file_path: file_path.to_string(),
                    line: ln,
                    caller_name: String::new(),
                });
            }
        }
        Language::Rust => {
            // reqwest::get, client.get, client.post
            let patterns = [
                ("reqwest::get(", HttpMethod::Get), (".get(", HttpMethod::Get),
                (".post(", HttpMethod::Post), (".put(", HttpMethod::Put),
                (".delete(", HttpMethod::Delete),
            ];
            for (pattern, method) in &patterns {
                if line.contains(pattern) {
                    if let Some(url) = extract_url_from_call(line) {
                        if url.starts_with('/') || url.contains("://") || url.contains("/api") {
                            return Some(HttpClientCall {
                                method: *method,
                                url_pattern: normalize_url_pattern(&url),
                                body_fields: extract_body_fields(line),
                                expected_response_fields: Vec::new(),
                                file_path: file_path.to_string(),
                                line: ln,
                                caller_name: String::new(),
                            });
                        }
                    }
                }
            }
        }
        _ => {}
    }

    None
}

fn extract_url_from_call(text: &str) -> Option<String> {
    // Find first string literal: "..." or '...' or `...`
    for delim in ['"', '\'', '`'] {
        if let Some(start) = text.find(delim) {
            if let Some(end) = text[start + 1..].find(delim) {
                let url = &text[start + 1..start + 1 + end];
                if url.starts_with('/') || url.contains("://") || url.contains("/api") {
                    return Some(url.to_string());
                }
            }
        }
    }
    None
}

fn extract_method_from_options(text: &str) -> Option<HttpMethod> {
    let lower = text.to_lowercase();
    if lower.contains("method") {
        if lower.contains("\"post\"") || lower.contains("'post'") { return Some(HttpMethod::Post); }
        if lower.contains("\"put\"") || lower.contains("'put'") { return Some(HttpMethod::Put); }
        if lower.contains("\"delete\"") || lower.contains("'delete'") { return Some(HttpMethod::Delete); }
        if lower.contains("\"patch\"") || lower.contains("'patch'") { return Some(HttpMethod::Patch); }
    }
    None
}

fn extract_body_fields(text: &str) -> Vec<String> {
    let mut fields = Vec::new();
    // Find body-related brace groups: JSON.stringify({...}), body: {...}, json={...}
    // Collect all `{...}` blocks and pick the best one
    let body_indicators = ["stringify(", "body:", "json=", "json:", "data:"];

    for indicator in &body_indicators {
        if let Some(ind_pos) = text.find(indicator) {
            let after = &text[ind_pos..];
            if let Some(brace_start) = after.find('{') {
                let abs_start = ind_pos + brace_start;
                if let Some(inner) = extract_balanced_braces(&text[abs_start..]) {
                    for part in inner.split(',') {
                        let part = part.trim();
                        if part.is_empty() { continue; }
                        let field = if let Some(colon) = part.find(':') {
                            part[..colon].trim()
                        } else {
                            part
                        };
                        let field = field.trim_matches(|c: char| !c.is_alphanumeric() && c != '_');
                        if !field.is_empty() && !is_js_keyword(field) {
                            fields.push(field.to_string());
                        }
                    }
                    if !fields.is_empty() {
                        return fields;
                    }
                }
            }
        }
    }

    // Fallback: first brace group
    if let Some(brace_start) = text.find('{') {
        if let Some(inner) = extract_balanced_braces(&text[brace_start..]) {
            for part in inner.split(',') {
                let part = part.trim();
                if part.is_empty() { continue; }
                let field = if let Some(colon) = part.find(':') {
                    part[..colon].trim()
                } else {
                    part
                };
                let field = field.trim_matches(|c: char| !c.is_alphanumeric() && c != '_');
                if !field.is_empty() && !is_js_keyword(field) {
                    fields.push(field.to_string());
                }
            }
        }
    }
    fields
}

fn extract_balanced_braces(text: &str) -> Option<String> {
    if !text.starts_with('{') { return None; }
    let mut depth = 0;
    let mut end = 0;
    for (i, ch) in text.chars().enumerate() {
        match ch {
            '{' => depth += 1,
            '}' => { depth -= 1; if depth == 0 { end = i; break; } }
            _ => {}
        }
    }
    if end > 1 {
        Some(text[1..end].to_string())
    } else {
        None
    }
}

fn extract_response_field_access(text: &str) -> Vec<String> {
    let mut fields = Vec::new();
    // response.data.users, data.results, res.body.items
    for pattern in &[".data.", ".body.", ".json()."] {
        if let Some(pos) = text.find(pattern) {
            let after = &text[pos + pattern.len()..];
            let field: String = after.chars()
                .take_while(|c| c.is_alphanumeric() || *c == '_')
                .collect();
            if !field.is_empty() {
                fields.push(field);
            }
        }
    }
    fields
}

fn is_js_keyword(s: &str) -> bool {
    matches!(s, "const" | "let" | "var" | "function" | "return" | "if" | "else" |
        "true" | "false" | "null" | "undefined" | "new" | "this" | "class" |
        "method" | "headers" | "body" | "JSON" | "stringify" | "async" | "await")
}

fn normalize_url_pattern(url: &str) -> String {
    // Replace dynamic segments: /users/123 → /users/:id, /users/${id} → /users/:id
    let mut normalized = String::new();
    let mut chars = url.chars().peekable();
    while let Some(ch) = chars.next() {
        if ch == '$' && chars.peek() == Some(&'{') {
            // Template literal: ${...}
            chars.next(); // consume '{'
            while let Some(c) = chars.next() {
                if c == '}' { break; }
            }
            normalized.push_str(":param");
        } else {
            normalized.push(ch);
        }
    }
    // Remove trailing slashes and query strings
    if let Some(q) = normalized.find('?') {
        normalized.truncate(q);
    }
    normalized.trim_end_matches('/').to_string()
}

/// Normalize a route path for comparison: /api/users/:id → /api/users/:param
fn normalize_route_for_matching(path: &str) -> String {
    path.split('/')
        .map(|seg| {
            if seg.starts_with(':') || seg.starts_with('{') {
                ":param"
            } else {
                seg
            }
        })
        .collect::<Vec<_>>()
        .join("/")
}

/// Run cross-service analysis across all files in the graph.
pub fn analyze_cross_service(graph: &Graph) -> Vec<CrossServiceIssue> {
    let mut all_routes: Vec<ApiRoute> = Vec::new();
    let mut all_client_calls: Vec<HttpClientCall> = Vec::new();

    for sym in graph.all_symbols() {
        if !matches!(sym.kind, Kind::Function | Kind::Method) { continue; }
        let source = sym.source();
        if source.is_empty() { continue; }
        let file_path = graph.file_path(sym.file_id).unwrap_or_default();
        let lang = match Language::from_path(Path::new(&file_path)) {
            Some(l) => l,
            None => continue,
        };

        let routes = apitestgen::extract_routes(&source, lang, &file_path);
        all_routes.extend(routes);

        let calls = extract_client_calls(&source, lang, &file_path);
        all_client_calls.extend(calls);
    }

    match_routes_to_calls(&all_routes, &all_client_calls)
}

/// Match route definitions against client calls and detect mismatches.
pub fn match_routes_to_calls(
    routes: &[ApiRoute],
    calls: &[HttpClientCall],
) -> Vec<CrossServiceIssue> {
    let mut issues = Vec::new();
    let mut matched_routes: Vec<bool> = vec![false; routes.len()];
    let mut matched_calls: Vec<bool> = vec![false; calls.len()];

    for (ci, call) in calls.iter().enumerate() {
        let call_normalized = normalize_route_for_matching(&call.url_pattern);

        for (ri, route) in routes.iter().enumerate() {
            let route_normalized = normalize_route_for_matching(&route.path);

            if !paths_match(&call_normalized, &route_normalized) {
                continue;
            }

            matched_routes[ri] = true;
            matched_calls[ci] = true;

            // Same file → skip (not cross-service)
            if call.file_path == route.file_path { continue; }

            // Check HTTP method mismatch
            if call.method != route.method {
                issues.push(CrossServiceIssue {
                    kind: CrossServiceIssueKind::MethodMismatch,
                    route_file: route.file_path.clone(),
                    route_line: route.line,
                    client_file: call.file_path.clone(),
                    client_line: call.line,
                    description: format!(
                        "HTTP method mismatch on `{}`: client uses {} but route expects {}",
                        route.path, call.method.as_str(), route.method.as_str(),
                    ),
                });
            }

            // Check response shape mismatch: client expects fields the route doesn't provide
            if !call.expected_response_fields.is_empty() && !route.branch_conditions.is_empty() {
                // route.branch_conditions contains handler body text fragments
                // that we can scan for response field names
                let handler_text = route.branch_conditions.join(" ");
                for expected_field in &call.expected_response_fields {
                    let field_lower = expected_field.to_lowercase();
                    let handler_lower = handler_text.to_lowercase();
                    if !handler_lower.contains(&field_lower)
                        && !handler_lower.contains(&normalize_field_name(&field_lower))
                    {
                        issues.push(CrossServiceIssue {
                            kind: CrossServiceIssueKind::ResponseShapeMismatch,
                            route_file: route.file_path.clone(),
                            route_line: route.line,
                            client_file: call.file_path.clone(),
                            client_line: call.line,
                            description: format!(
                                "Response shape mismatch on `{}`: client reads `{}` from response but handler may not return it",
                                route.path, expected_field,
                            ),
                        });
                    }
                }
            }

            // Check body field mismatches (client sends fields the route doesn't expect)
            if !call.body_fields.is_empty() {
                let route_body_params: Vec<&str> = route.params.iter()
                    .filter(|p| p.location == ParamLocation::Body)
                    .map(|p| p.name.as_str())
                    .collect();

                if !route_body_params.is_empty() {
                    for client_field in &call.body_fields {
                        let client_lower = client_field.to_lowercase();
                        let has_match = route_body_params.iter().any(|rp| {
                            let route_lower = rp.to_lowercase();
                            route_lower == client_lower
                                || normalize_field_name(&route_lower) == normalize_field_name(&client_lower)
                        });
                        if !has_match {
                            issues.push(CrossServiceIssue {
                                kind: CrossServiceIssueKind::FieldMismatch,
                                route_file: route.file_path.clone(),
                                route_line: route.line,
                                client_file: call.file_path.clone(),
                                client_line: call.line,
                                description: format!(
                                    "Field mismatch on `{}`: client sends `{}` but route expects [{}]",
                                    route.path, client_field,
                                    route_body_params.join(", "),
                                ),
                            });
                        }
                    }

                    // Check required route params not sent by client
                    for param in &route.params {
                        if param.location == ParamLocation::Body && param.required {
                            let param_lower = param.name.to_lowercase();
                            let has_match = call.body_fields.iter().any(|cf| {
                                let cf_lower = cf.to_lowercase();
                                cf_lower == param_lower
                                    || normalize_field_name(&cf_lower) == normalize_field_name(&param_lower)
                            });
                            if !has_match {
                                issues.push(CrossServiceIssue {
                                    kind: CrossServiceIssueKind::MissingRequiredParam,
                                    route_file: route.file_path.clone(),
                                    route_line: route.line,
                                    client_file: call.file_path.clone(),
                                    client_line: call.line,
                                    description: format!(
                                        "Missing required param on `{}`: route expects `{}` but client doesn't send it",
                                        route.path, param.name,
                                    ),
                                });
                            }
                        }
                    }
                }
            }
        }
    }

    // Orphan routes: defined but never called from any client
    for (ri, route) in routes.iter().enumerate() {
        if !matched_routes[ri] && !is_internal_route(&route.path) {
            issues.push(CrossServiceIssue {
                kind: CrossServiceIssueKind::OrphanRoute,
                route_file: route.file_path.clone(),
                route_line: route.line,
                client_file: String::new(),
                client_line: 0,
                description: format!(
                    "Orphan route: `{} {}` is defined but never called by any client in the workspace",
                    route.method.as_str(), route.path,
                ),
            });
        }
    }

    // Orphan client calls: calling a URL that no route handles
    for (ci, call) in calls.iter().enumerate() {
        if !matched_calls[ci] && !is_external_url(&call.url_pattern) {
            issues.push(CrossServiceIssue {
                kind: CrossServiceIssueKind::OrphanClientCall,
                route_file: String::new(),
                route_line: 0,
                client_file: call.file_path.clone(),
                client_line: call.line,
                description: format!(
                    "Orphan client call: `{} {}` — no matching route definition found in workspace",
                    call.method.as_str(), call.url_pattern,
                ),
            });
        }
    }

    issues.sort_by_key(|i| (i.client_file.clone(), i.client_line));
    issues.dedup_by(|a, b| {
        a.client_file == b.client_file && a.client_line == b.client_line
            && a.route_file == b.route_file && a.description == b.description
    });
    issues
}

fn paths_match(a: &str, b: &str) -> bool {
    let a_segs: Vec<&str> = a.split('/').filter(|s| !s.is_empty()).collect();
    let b_segs: Vec<&str> = b.split('/').filter(|s| !s.is_empty()).collect();

    if a_segs.len() != b_segs.len() { return false; }

    a_segs.iter().zip(b_segs.iter()).all(|(a, b)| {
        a == b || *a == ":param" || *b == ":param"
    })
}

fn is_internal_route(path: &str) -> bool {
    path.contains("/health") || path.contains("/metrics") || path.contains("/ready")
        || path.contains("/live") || path.contains("/ping")
}

fn is_external_url(url: &str) -> bool {
    url.contains("://") && !url.contains("localhost") && !url.contains("127.0.0.1")
}

/// Normalize field names: camelCase ↔ snake_case (e.g. emailAddress ↔ email_address)
fn normalize_field_name(name: &str) -> String {
    let mut result = String::new();
    for (i, ch) in name.chars().enumerate() {
        if ch == '_' || ch == '-' {
            continue;
        }
        result.push(ch.to_ascii_lowercase());
    }
    result
}

/// Convert CrossServiceIssue to wrkr Issue.
pub fn cross_service_issue_to_issue(csi: &CrossServiceIssue) -> Issue {
    let (severity, code) = match csi.kind {
        CrossServiceIssueKind::FieldMismatch => (Severity::Error, "DIM-XSVC-001"),
        CrossServiceIssueKind::MethodMismatch => (Severity::Error, "DIM-XSVC-002"),
        CrossServiceIssueKind::MissingRequiredParam => (Severity::Error, "DIM-XSVC-003"),
        CrossServiceIssueKind::OrphanRoute => (Severity::Info, "DIM-XSVC-004"),
        CrossServiceIssueKind::OrphanClientCall => (Severity::Warning, "DIM-XSVC-005"),
        CrossServiceIssueKind::TypeMismatch => (Severity::Error, "DIM-XSVC-006"),
        CrossServiceIssueKind::ResponseShapeMismatch => (Severity::Warning, "DIM-XSVC-007"),
    };

    let file = if !csi.client_file.is_empty() {
        csi.client_file.clone()
    } else {
        csi.route_file.clone()
    };
    let line = if csi.client_line > 0 { csi.client_line } else { csi.route_line };

    Issue {
        file,
        line,
        col: 0,
        end_line: line,
        end_col: 0,
        severity,
        code: leak_code(code),
        message: csi.description.clone(),
        category: Category::Contract,
        level: AnalysisLevel::CrossFunction,
        fix: None,
    }
}

/// A service connection discovered from infrastructure files.
#[derive(Debug, Clone)]
pub struct ServiceConnection {
    pub from_service: String,
    pub to_service: String,
    pub url: String,
    pub source_file: String,
}

/// Parse docker-compose.yml content to discover service connections.
pub fn parse_docker_compose(content: &str, file_path: &str) -> Vec<ServiceConnection> {
    let mut connections = Vec::new();
    let mut current_service = String::new();
    let mut in_services = false;
    let mut in_environment = false;
    let mut in_depends_on = false;
    let indent_threshold = 2;

    for line in content.lines() {
        let trimmed = line.trim();
        let indent = line.len() - line.trim_start().len();

        if trimmed == "services:" {
            in_services = true;
            continue;
        }

        if in_services && indent == indent_threshold && trimmed.ends_with(':') && !trimmed.contains(' ') {
            current_service = trimmed.trim_end_matches(':').to_string();
            in_environment = false;
            in_depends_on = false;
            continue;
        }

        if !current_service.is_empty() {
            if trimmed == "environment:" || trimmed.starts_with("environment:") {
                in_environment = true;
                in_depends_on = false;
                continue;
            }
            if trimmed == "depends_on:" || trimmed.starts_with("depends_on:") {
                in_depends_on = true;
                in_environment = false;
                continue;
            }
            if indent <= indent_threshold + 2 && !trimmed.starts_with('-') && !trimmed.starts_with("- ") {
                if !trimmed.is_empty() && !trimmed.starts_with('#') {
                    in_environment = false;
                    in_depends_on = false;
                }
            }

            if in_depends_on {
                let dep = trimmed.trim_start_matches("- ").trim_end_matches(':').trim();
                if !dep.is_empty() {
                    connections.push(ServiceConnection {
                        from_service: current_service.clone(),
                        to_service: dep.to_string(),
                        url: String::new(),
                        source_file: file_path.to_string(),
                    });
                }
            }

            if in_environment {
                // Look for URL patterns: API_URL: http://service:port
                if let Some(eq_pos) = trimmed.find(':').or_else(|| trimmed.find('=')) {
                    let value = trimmed[eq_pos + 1..].trim().trim_matches('"').trim_matches('\'');
                    if value.contains("://") {
                        // Extract target service from URL: http://api:3000 → "api"
                        if let Some(host) = extract_host_from_url(value) {
                            connections.push(ServiceConnection {
                                from_service: current_service.clone(),
                                to_service: host.clone(),
                                url: value.to_string(),
                                source_file: file_path.to_string(),
                            });
                        }
                    }
                }
            }
        }
    }

    connections
}

/// Parse Kubernetes manifest for service connections.
pub fn parse_k8s_manifest(content: &str, file_path: &str) -> Vec<ServiceConnection> {
    let mut connections = Vec::new();

    // Look for environment variable definitions with service URLs
    let mut current_container = String::new();
    for line in content.lines() {
        let trimmed = line.trim();

        if trimmed.starts_with("name:") && !trimmed.contains("://") {
            let name = trimmed.strip_prefix("name:").unwrap_or("").trim().trim_matches('"');
            if !name.is_empty() {
                current_container = name.to_string();
            }
        }

        // value: "http://service-name:port/path"
        if trimmed.starts_with("value:") {
            let value = trimmed.strip_prefix("value:").unwrap_or("").trim().trim_matches('"');
            if value.contains("://") {
                if let Some(host) = extract_host_from_url(value) {
                    connections.push(ServiceConnection {
                        from_service: current_container.clone(),
                        to_service: host,
                        url: value.to_string(),
                        source_file: file_path.to_string(),
                    });
                }
            }
        }
    }

    connections
}

fn extract_host_from_url(url: &str) -> Option<String> {
    let after_scheme = url.split("://").nth(1)?;
    let host_port = after_scheme.split('/').next()?;
    let host = host_port.split(':').next()?;
    if host.is_empty() || host == "localhost" || host == "127.0.0.1" {
        return None;
    }
    Some(host.to_string())
}

/// Enhance response field extraction to look deeper in subsequent lines.
pub fn extract_response_fields_deep(source: &str, call_line: u32) -> Vec<String> {
    let mut fields = Vec::new();
    let lines: Vec<&str> = source.lines().collect();
    let start = call_line.saturating_sub(1) as usize;

    // Scan up to 10 lines after the call for response field access
    for i in start..(start + 10).min(lines.len()) {
        let line = lines[i];
        // .data.fieldName, .body.fieldName, ["fieldName"], .fieldName
        for pattern in &[".data.", ".body.", ".json().", ".result.", ".results.", ".response."] {
            let mut search_from = 0;
            while let Some(pos) = line[search_from..].find(pattern) {
                let abs = search_from + pos + pattern.len();
                let after = &line[abs..];
                let field: String = after.chars()
                    .take_while(|c| c.is_alphanumeric() || *c == '_')
                    .collect();
                if !field.is_empty() && field.len() >= 2 {
                    fields.push(field);
                }
                search_from = abs + 1;
            }
        }

        // Destructuring: const { users, total } = await res.json()
        // const { users, total } = data
        if line.contains('{') && line.contains('}') && (line.contains("await") || line.contains("json") || line.contains("data") || line.contains("response")) {
            if let Some(brace_start) = line.find('{') {
                if let Some(brace_end) = line[brace_start..].find('}') {
                    let inner = &line[brace_start + 1..brace_start + brace_end];
                    for part in inner.split(',') {
                        let field = part.trim().split(':').next().unwrap_or("").trim();
                        let field = field.split(' ').last().unwrap_or("");
                        if field.len() >= 2 && field.chars().all(|c| c.is_alphanumeric() || c == '_') {
                            fields.push(field.to_string());
                        }
                    }
                }
            }
        }
    }

    fields.sort();
    fields.dedup();
    fields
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
    fn extract_fetch_call() {
        let source = r#"
const getUsers = async () => {
    const res = await fetch("/api/users", { method: "POST", body: JSON.stringify({ name, email }) });
    return res.json();
};
"#;
        let calls = extract_client_calls(source, Language::TypeScript, "client.ts");
        assert!(!calls.is_empty(), "should detect fetch call: {:?}", calls);
        assert_eq!(calls[0].method, HttpMethod::Post);
        assert!(calls[0].url_pattern.contains("/api/users"));
    }

    #[test]
    fn extract_axios_call() {
        let source = r#"
const createUser = (data) => axios.post("/api/users", { username, email });
"#;
        let calls = extract_client_calls(source, Language::TypeScript, "client.ts");
        assert!(!calls.is_empty(), "should detect axios call");
        assert_eq!(calls[0].method, HttpMethod::Post);
    }

    #[test]
    fn detect_method_mismatch() {
        let routes = vec![ApiRoute {
            method: HttpMethod::Post,
            path: "/api/users".into(),
            handler_name: "create_user".into(),
            params: vec![],
            file_path: "api/routes.py".into(),
            line: 10,
            branch_conditions: vec![],
        }];
        let calls = vec![HttpClientCall {
            method: HttpMethod::Get,
            url_pattern: "/api/users".into(),
            body_fields: vec![],
            expected_response_fields: vec![],
            file_path: "web/client.ts".into(),
            line: 5,
            caller_name: String::new(),
        }];
        let issues = match_routes_to_calls(&routes, &calls);
        assert!(issues.iter().any(|i| i.kind == CrossServiceIssueKind::MethodMismatch),
            "should detect method mismatch: {:?}", issues);
    }

    #[test]
    fn detect_field_mismatch() {
        let routes = vec![ApiRoute {
            method: HttpMethod::Post,
            path: "/api/users".into(),
            handler_name: "create_user".into(),
            params: vec![
                ApiParam { name: "username".into(), location: ParamLocation::Body, param_type: "string".into(), required: true },
                ApiParam { name: "email_address".into(), location: ParamLocation::Body, param_type: "string".into(), required: true },
            ],
            file_path: "api/routes.py".into(),
            line: 10,
            branch_conditions: vec![],
        }];
        let calls = vec![HttpClientCall {
            method: HttpMethod::Post,
            url_pattern: "/api/users".into(),
            body_fields: vec!["name".into(), "email".into()],
            expected_response_fields: vec![],
            file_path: "web/client.ts".into(),
            line: 5,
            caller_name: String::new(),
        }];
        let issues = match_routes_to_calls(&routes, &calls);
        assert!(issues.iter().any(|i| i.kind == CrossServiceIssueKind::FieldMismatch),
            "should detect field name mismatch: {:?}", issues);
    }

    #[test]
    fn normalize_camel_snake() {
        assert_eq!(normalize_field_name("emailAddress"), "emailaddress");
        assert_eq!(normalize_field_name("email_address"), "emailaddress");
    }

    #[test]
    fn url_pattern_normalization() {
        assert_eq!(normalize_url_pattern("/api/users"), "/api/users");
        assert_eq!(normalize_url_pattern("/api/users/"), "/api/users");
    }

    #[test]
    fn path_matching() {
        assert!(paths_match("/api/users", "/api/users"));
        assert!(paths_match("/api/users/:param", "/api/users/:param"));
        assert!(!paths_match("/api/users", "/api/posts"));
        assert!(!paths_match("/api/users", "/api/users/details"));
    }

    #[test]
    fn multiline_fetch_extraction() {
        let source = r#"
async function createUser(data) {
    const res = await fetch("/api/users", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ name, email, age })
    });
    return res.json();
}
"#;
        let calls = extract_client_calls(source, Language::TypeScript, "client.ts");
        assert!(!calls.is_empty(), "should detect multiline fetch: {:?}", calls);
        assert_eq!(calls[0].method, HttpMethod::Post);
        assert!(calls[0].body_fields.contains(&"name".to_string()));
        assert!(calls[0].body_fields.contains(&"email".to_string()));
    }

    #[test]
    fn indirect_url_resolution() {
        let source = r#"
const API_BASE = "/api";
const USERS_URL = API_BASE + "/users";
const res = await fetch(USERS_URL);
"#;
        let constants = build_string_constant_map(source);
        assert_eq!(constants.get("API_BASE"), Some(&"/api".to_string()));
    }

    #[test]
    fn docker_compose_parsing() {
        let content = r#"
services:
  web:
    depends_on:
      - api
    environment:
      API_URL: http://api:3000
  api:
    depends_on:
      - db
    environment:
      DB_URL: http://db:5432
  db:
    image: postgres
"#;
        let connections = parse_docker_compose(content, "docker-compose.yml");
        assert!(connections.iter().any(|c| c.from_service == "web" && c.to_service == "api"),
            "should detect web→api: {:?}", connections);
    }

    #[test]
    fn response_field_deep_extraction() {
        let source = r#"
const res = await fetch("/api/users");
const data = await res.json();
const { users, totalCount } = data;
console.log(users);
"#;
        let fields = extract_response_fields_deep(source, 2);
        assert!(fields.contains(&"users".to_string()),
            "should find destructured field: {:?}", fields);
    }
}
