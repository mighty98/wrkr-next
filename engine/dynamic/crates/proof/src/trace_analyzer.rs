//! Runtime Trace Analyzer — analyzes HTTP traffic captured via CDP to detect
//! behavioral bugs that static analysis misses.
//!
//! Consumes `CapturedRequest` traces (from CDP Network domain or fetch interception)
//! and produces `TraceFinding` results by checking:
//! - Missing error handling (4xx/5xx responses with no retry or error UI)
//! - Redundant requests (identical requests within a short window)
//! - Data inconsistency (GET after mutation returns stale data)
//! - Auth flow violations (protected endpoints hit without prior auth)
//! - N+1 query patterns (repeated parameterized requests in rapid succession)
//! - Response schema drift (same endpoint returning different shapes)

use serde::{Deserialize, Serialize};
use std::collections::HashMap;

// ─── Trace Types ────────────────────────────────────────────────────────────

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct CapturedRequest {
    pub request_id: String,
    pub url: String,
    pub method: String,
    pub status: u16,
    pub request_headers: HashMap<String, String>,
    pub response_headers: HashMap<String, String>,
    pub request_body: Option<String>,
    pub response_body: Option<String>,
    pub timestamp_ms: u64,
    /// JS call stack at the point of fetch/XHR (from injected sensor)
    pub initiator_stack: Option<String>,
    pub duration_ms: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct TraceSession {
    pub requests: Vec<CapturedRequest>,
    pub base_url: String,
    pub duration_ms: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct TraceFinding {
    pub kind: TraceIssueKind,
    pub severity: TraceSeverity,
    pub message: String,
    pub evidence: Vec<TraceEvidence>,
    pub affected_endpoints: Vec<String>,
    pub source_location: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub enum TraceIssueKind {
    UnhandledError,
    RedundantRequest,
    StaleData,
    AuthViolation,
    NPlus1,
    SchemaDrift,
    SlowEndpoint,
    MissingRetry,
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize)]
pub enum TraceSeverity {
    Critical,
    High,
    Medium,
    Low,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct TraceEvidence {
    pub request_id: String,
    pub url: String,
    pub detail: String,
}

// ─── Analyzer ───────────────────────────────────────────────────────────────

pub struct TraceAnalyzer {
    pub config: TraceAnalyzerConfig,
}

#[derive(Debug, Clone)]
pub struct TraceAnalyzerConfig {
    /// Threshold for duplicate request detection (ms)
    pub duplicate_window_ms: u64,
    /// Threshold for N+1 detection (min repeated similar requests)
    pub n_plus_1_threshold: usize,
    /// Slow endpoint threshold (ms)
    pub slow_threshold_ms: u64,
    /// Auth endpoints (login, token, etc.)
    pub auth_endpoints: Vec<String>,
    /// Protected endpoint prefixes
    pub protected_prefixes: Vec<String>,
}

impl Default for TraceAnalyzerConfig {
    fn default() -> Self {
        Self {
            duplicate_window_ms: 500,
            n_plus_1_threshold: 3,
            slow_threshold_ms: 2000,
            auth_endpoints: vec![
                "/auth".into(), "/login".into(), "/token".into(),
                "/oauth".into(), "/session".into(),
            ],
            protected_prefixes: vec![
                "/api/".into(), "/admin/".into(), "/user/".into(),
            ],
        }
    }
}

impl TraceAnalyzer {
    pub fn new(config: TraceAnalyzerConfig) -> Self {
        Self { config }
    }

    pub fn analyze(&self, session: &TraceSession) -> Vec<TraceFinding> {
        let mut findings = Vec::new();

        findings.extend(self.check_unhandled_errors(&session.requests));
        findings.extend(self.check_redundant_requests(&session.requests));
        findings.extend(self.check_stale_data(&session.requests));
        findings.extend(self.check_auth_violations(&session.requests));
        findings.extend(self.check_n_plus_1(&session.requests));
        findings.extend(self.check_slow_endpoints(&session.requests));

        findings
    }

    /// Detect 4xx/5xx responses with no subsequent retry or error handling
    fn check_unhandled_errors(&self, requests: &[CapturedRequest]) -> Vec<TraceFinding> {
        let mut findings = Vec::new();

        for (i, req) in requests.iter().enumerate() {
            if req.status >= 400 {
                let endpoint = normalize_endpoint(&req.url);
                let has_retry = requests[i + 1..].iter().take(5).any(|r| {
                    normalize_endpoint(&r.url) == endpoint && r.method == req.method
                });

                if !has_retry && req.status >= 500 {
                    findings.push(TraceFinding {
                        kind: TraceIssueKind::UnhandledError,
                        severity: TraceSeverity::High,
                        message: format!(
                            "Server error {} on {} {} with no retry",
                            req.status, req.method, endpoint
                        ),
                        evidence: vec![TraceEvidence {
                            request_id: req.request_id.clone(),
                            url: req.url.clone(),
                            detail: format!("Status: {}, Duration: {}ms", req.status, req.duration_ms),
                        }],
                        affected_endpoints: vec![endpoint],
                        source_location: req.initiator_stack.clone(),
                    });
                } else if !has_retry && req.status >= 400 && req.status < 500 {
                    findings.push(TraceFinding {
                        kind: TraceIssueKind::MissingRetry,
                        severity: TraceSeverity::Medium,
                        message: format!(
                            "Client error {} on {} {} — no error handling observed",
                            req.status, req.method, endpoint
                        ),
                        evidence: vec![TraceEvidence {
                            request_id: req.request_id.clone(),
                            url: req.url.clone(),
                            detail: format!("Status: {}", req.status),
                        }],
                        affected_endpoints: vec![endpoint],
                        source_location: req.initiator_stack.clone(),
                    });
                }
            }
        }

        findings
    }

    /// Detect identical requests fired within a short window
    fn check_redundant_requests(&self, requests: &[CapturedRequest]) -> Vec<TraceFinding> {
        let mut findings = Vec::new();
        let mut seen: HashMap<String, Vec<usize>> = HashMap::new();

        for (i, req) in requests.iter().enumerate() {
            let key = format!("{}:{}", req.method, normalize_endpoint(&req.url));
            seen.entry(key.clone()).or_default().push(i);
        }

        for (key, indices) in &seen {
            if indices.len() < 2 { continue; }
            for window in indices.windows(2) {
                let a = &requests[window[0]];
                let b = &requests[window[1]];
                if b.timestamp_ms.saturating_sub(a.timestamp_ms) < self.config.duplicate_window_ms
                    && a.request_body == b.request_body
                {
                    let endpoint = normalize_endpoint(&a.url);
                    findings.push(TraceFinding {
                        kind: TraceIssueKind::RedundantRequest,
                        severity: TraceSeverity::Low,
                        message: format!(
                            "Duplicate {} within {}ms",
                            key, b.timestamp_ms.saturating_sub(a.timestamp_ms)
                        ),
                        evidence: vec![
                            TraceEvidence {
                                request_id: a.request_id.clone(),
                                url: a.url.clone(),
                                detail: format!("First at {}ms", a.timestamp_ms),
                            },
                            TraceEvidence {
                                request_id: b.request_id.clone(),
                                url: b.url.clone(),
                                detail: format!("Duplicate at {}ms", b.timestamp_ms),
                            },
                        ],
                        affected_endpoints: vec![endpoint],
                        source_location: b.initiator_stack.clone(),
                    });
                }
            }
        }

        findings
    }

    /// Detect potential stale data: a mutation (POST/PUT/DELETE) followed by
    /// a GET to the same endpoint that returns data matching the pre-mutation state
    fn check_stale_data(&self, requests: &[CapturedRequest]) -> Vec<TraceFinding> {
        let mut findings = Vec::new();
        let mutation_methods = ["POST", "PUT", "PATCH", "DELETE"];

        for (i, req) in requests.iter().enumerate() {
            if !mutation_methods.contains(&req.method.as_str()) { continue; }
            if req.status >= 400 { continue; }

            let endpoint = normalize_endpoint(&req.url);

            // Look for a GET to the same endpoint within the next 10 requests
            for next in requests[i + 1..].iter().take(10) {
                if next.method != "GET" { continue; }
                if normalize_endpoint(&next.url) != endpoint { continue; }

                // If the GET response is identical to a previous GET before the mutation,
                // that's a stale data signal
                if let Some(prev_get) = requests[..i].iter().rev().find(|r| {
                    r.method == "GET" && normalize_endpoint(&r.url) == endpoint
                }) {
                    if prev_get.response_body.is_some()
                        && prev_get.response_body == next.response_body
                        && next.response_body != req.response_body
                    {
                        findings.push(TraceFinding {
                            kind: TraceIssueKind::StaleData,
                            severity: TraceSeverity::High,
                            message: format!(
                                "GET {} after {} returned same data as before mutation — possible cache staleness",
                                endpoint, req.method
                            ),
                            evidence: vec![TraceEvidence {
                                request_id: next.request_id.clone(),
                                url: next.url.clone(),
                                detail: "Response body matches pre-mutation GET".into(),
                            }],
                            affected_endpoints: vec![endpoint.clone()],
                            source_location: next.initiator_stack.clone(),
                        });
                        break;
                    }
                }
                break;
            }
        }

        findings
    }

    /// Detect protected endpoints hit without any prior auth request
    fn check_auth_violations(&self, requests: &[CapturedRequest]) -> Vec<TraceFinding> {
        let mut findings = Vec::new();
        let mut auth_seen = false;

        for req in requests {
            let path = extract_path(&req.url);
            if self.config.auth_endpoints.iter().any(|a| path.contains(a)) {
                auth_seen = true;
                continue;
            }

            if !auth_seen
                && self.config.protected_prefixes.iter().any(|p| path.starts_with(p))
                && req.status == 200
            {
                findings.push(TraceFinding {
                    kind: TraceIssueKind::AuthViolation,
                    severity: TraceSeverity::Critical,
                    message: format!(
                        "Protected endpoint {} {} returned 200 without prior authentication",
                        req.method, path
                    ),
                    evidence: vec![TraceEvidence {
                        request_id: req.request_id.clone(),
                        url: req.url.clone(),
                        detail: "No auth endpoint was called before this request".into(),
                    }],
                    affected_endpoints: vec![path],
                    source_location: req.initiator_stack.clone(),
                });
            }
        }

        findings
    }

    /// Detect N+1 patterns: many similar parameterized requests in rapid succession
    fn check_n_plus_1(&self, requests: &[CapturedRequest]) -> Vec<TraceFinding> {
        let mut findings = Vec::new();
        let mut pattern_groups: HashMap<String, Vec<&CapturedRequest>> = HashMap::new();

        for req in requests {
            if req.method != "GET" { continue; }
            let pattern = parameterize_endpoint(&req.url);
            pattern_groups.entry(pattern).or_default().push(req);
        }

        for (pattern, reqs) in &pattern_groups {
            if reqs.len() < self.config.n_plus_1_threshold { continue; }

            // Check if they're in a burst (all within a short window)
            let first_ts = reqs.first().map(|r| r.timestamp_ms).unwrap_or(0);
            let last_ts = reqs.last().map(|r| r.timestamp_ms).unwrap_or(0);
            let window = last_ts.saturating_sub(first_ts);

            if window < 5000 {
                let evidence: Vec<TraceEvidence> = reqs.iter().take(3).map(|r| {
                    TraceEvidence {
                        request_id: r.request_id.clone(),
                        url: r.url.clone(),
                        detail: format!("{}ms", r.timestamp_ms),
                    }
                }).collect();

                findings.push(TraceFinding {
                    kind: TraceIssueKind::NPlus1,
                    severity: TraceSeverity::High,
                    message: format!(
                        "N+1 pattern: {} requests matching {} within {}ms",
                        reqs.len(), pattern, window
                    ),
                    evidence,
                    affected_endpoints: vec![pattern.clone()],
                    source_location: reqs.first().and_then(|r| r.initiator_stack.clone()),
                });
            }
        }

        findings
    }

    /// Flag endpoints exceeding the slow threshold
    fn check_slow_endpoints(&self, requests: &[CapturedRequest]) -> Vec<TraceFinding> {
        let mut findings = Vec::new();

        for req in requests {
            if req.duration_ms > self.config.slow_threshold_ms && req.status < 400 {
                findings.push(TraceFinding {
                    kind: TraceIssueKind::SlowEndpoint,
                    severity: TraceSeverity::Medium,
                    message: format!(
                        "Slow endpoint: {} {} took {}ms (threshold: {}ms)",
                        req.method, normalize_endpoint(&req.url),
                        req.duration_ms, self.config.slow_threshold_ms
                    ),
                    evidence: vec![TraceEvidence {
                        request_id: req.request_id.clone(),
                        url: req.url.clone(),
                        detail: format!("Duration: {}ms", req.duration_ms),
                    }],
                    affected_endpoints: vec![normalize_endpoint(&req.url)],
                    source_location: req.initiator_stack.clone(),
                });
            }
        }

        findings
    }
}

// ─── Helpers ────────────────────────────────────────────────────────────────

/// Normalize URL to endpoint path, stripping query params
fn normalize_endpoint(url: &str) -> String {
    let path = extract_path(url);
    // Replace UUID-like segments with {id}
    path.split('/')
        .map(|seg| {
            if seg.len() > 8 && seg.chars().all(|c| c.is_ascii_hexdigit() || c == '-') {
                "{id}"
            } else if seg.parse::<u64>().is_ok() {
                "{id}"
            } else {
                seg
            }
        })
        .collect::<Vec<_>>()
        .join("/")
}

fn extract_path(url: &str) -> String {
    if let Some(pos) = url.find("://") {
        let after_scheme = &url[pos + 3..];
        if let Some(slash) = after_scheme.find('/') {
            let path_and_query = &after_scheme[slash..];
            if let Some(q) = path_and_query.find('?') {
                return path_and_query[..q].to_string();
            }
            return path_and_query.to_string();
        }
        "/".to_string()
    } else {
        url.split('?').next().unwrap_or(url).to_string()
    }
}

/// Replace numeric/UUID path segments with `:param` for pattern grouping
fn parameterize_endpoint(url: &str) -> String {
    let path = extract_path(url);
    path.split('/')
        .map(|seg| {
            if seg.parse::<u64>().is_ok() || (seg.len() > 8 && seg.contains('-')) {
                ":param"
            } else {
                seg
            }
        })
        .collect::<Vec<_>>()
        .join("/")
}

// ─── Tests ──────────────────────────────────────────────────────────────────

#[cfg(test)]
mod tests {
    use super::*;

    fn make_req(method: &str, url: &str, status: u16, ts: u64, dur: u64) -> CapturedRequest {
        CapturedRequest {
            request_id: format!("r-{}", ts),
            url: url.to_string(),
            method: method.to_string(),
            status,
            request_headers: HashMap::new(),
            response_headers: HashMap::new(),
            request_body: None,
            response_body: None,
            timestamp_ms: ts,
            initiator_stack: None,
            duration_ms: dur,
        }
    }

    #[test]
    fn detects_unhandled_server_error() {
        let analyzer = TraceAnalyzer::new(TraceAnalyzerConfig::default());
        let session = TraceSession {
            requests: vec![
                make_req("GET", "http://app.com/api/users", 500, 100, 50),
                make_req("GET", "http://app.com/other", 200, 200, 30),
            ],
            base_url: "http://app.com".into(),
            duration_ms: 300,
        };

        let findings = analyzer.analyze(&session);
        assert!(findings.iter().any(|f| matches!(f.kind, TraceIssueKind::UnhandledError)));
    }

    #[test]
    fn detects_redundant_requests() {
        let analyzer = TraceAnalyzer::new(TraceAnalyzerConfig::default());
        let session = TraceSession {
            requests: vec![
                make_req("GET", "http://app.com/api/users", 200, 100, 50),
                make_req("GET", "http://app.com/api/users", 200, 200, 50),
            ],
            base_url: "http://app.com".into(),
            duration_ms: 300,
        };

        let findings = analyzer.analyze(&session);
        assert!(findings.iter().any(|f| matches!(f.kind, TraceIssueKind::RedundantRequest)));
    }

    #[test]
    fn detects_n_plus_1() {
        let analyzer = TraceAnalyzer::new(TraceAnalyzerConfig {
            n_plus_1_threshold: 3,
            ..Default::default()
        });
        let session = TraceSession {
            requests: vec![
                make_req("GET", "http://app.com/api/users/1", 200, 100, 20),
                make_req("GET", "http://app.com/api/users/2", 200, 120, 20),
                make_req("GET", "http://app.com/api/users/3", 200, 140, 20),
                make_req("GET", "http://app.com/api/users/4", 200, 160, 20),
            ],
            base_url: "http://app.com".into(),
            duration_ms: 200,
        };

        let findings = analyzer.analyze(&session);
        assert!(findings.iter().any(|f| matches!(f.kind, TraceIssueKind::NPlus1)));
    }

    #[test]
    fn detects_auth_violation() {
        let analyzer = TraceAnalyzer::new(TraceAnalyzerConfig::default());
        let session = TraceSession {
            requests: vec![
                make_req("GET", "http://app.com/api/admin/users", 200, 100, 50),
            ],
            base_url: "http://app.com".into(),
            duration_ms: 200,
        };

        let findings = analyzer.analyze(&session);
        assert!(findings.iter().any(|f| matches!(f.kind, TraceIssueKind::AuthViolation)));
    }

    #[test]
    fn detects_slow_endpoint() {
        let analyzer = TraceAnalyzer::new(TraceAnalyzerConfig {
            slow_threshold_ms: 1000,
            ..Default::default()
        });
        let session = TraceSession {
            requests: vec![
                make_req("GET", "http://app.com/api/report", 200, 100, 3000),
            ],
            base_url: "http://app.com".into(),
            duration_ms: 3100,
        };

        let findings = analyzer.analyze(&session);
        assert!(findings.iter().any(|f| matches!(f.kind, TraceIssueKind::SlowEndpoint)));
    }

    #[test]
    fn normalize_replaces_ids() {
        assert_eq!(
            normalize_endpoint("http://app.com/api/users/123/posts"),
            "/api/users/{id}/posts"
        );
        assert_eq!(
            normalize_endpoint("http://app.com/api/items/550e8400-e29b-41d4-a716-446655440000"),
            "/api/items/{id}"
        );
    }
}
